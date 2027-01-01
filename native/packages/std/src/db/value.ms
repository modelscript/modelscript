// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified dual-dialect SQL value, row, and virtual executor abstractions (`@modelscript/std/db/value`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Currency, Money, currencyMinorUnits } from "@modelscript/std/core/money";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseF64, parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { PgColumnDesc, PgDataRow } from "./postgres";
import { SqliteValue } from "./sqlite";

export enum SqlDialect {
  Sqlite = 0,
  Postgres = 1,
}

export enum DbValue {
  Null,
  Bool(bool),
  Int(i64),
  Float(f64),
  Text(String),
  Bytes(ByteBuffer),
}

export function dbValueFromSqlite(v: SqliteValue): DbValue {
  switch (v) {
    SqliteValue.Null => { return DbValue.Null; }
    SqliteValue.Int(n) => { return DbValue.Int(n); }
    SqliteValue.Float(f) => { return DbValue.Float(f); }
    SqliteValue.Text(s) => { return DbValue.Text(s); }
  }
  return DbValue.Null;
}

export function dbValueToSqlite(v: DbValue): SqliteValue {
  switch (v) {
    DbValue.Null => { return SqliteValue.Null; }
    DbValue.Bool(b) => { return SqliteValue.Int((1 as i64) if b else (0 as i64)); }
    DbValue.Int(n) => { return SqliteValue.Int(n); }
    DbValue.Float(f) => { return SqliteValue.Float(f); }
    DbValue.Text(s) => { return SqliteValue.Text(s); }
    DbValue.Bytes(buf) => { return SqliteValue.Text(buf.toView()); }
  }
  return SqliteValue.Null;
}

// PostgreSQL built-in OIDs for text-mode decoding in `DbRow.fromPgRow`.
const PG_OID_BOOL: i32 = 16;
const PG_OID_INT8: i32 = 20;
const PG_OID_INT2: i32 = 21;
const PG_OID_INT4: i32 = 23;
const PG_OID_FLOAT4: i32 = 700;
const PG_OID_FLOAT8: i32 = 701;

function dbErr(kind: i32, code: i32, msg: u8*): Error {
  return Error.withMessage(kind, code, String.fromCString(msg as usize));
}

function parseBoolText(s: String): bool throws Error {
  if (
    s.equals(String.fromCString("t" as usize)) ||
    s.equals(String.fromCString("true" as usize)) ||
    s.equals(String.fromCString("TRUE" as usize)) ||
    s.equals(String.fromCString("1" as usize))
  ) {
    return true;
  }
  if (
    s.equals(String.fromCString("f" as usize)) ||
    s.equals(String.fromCString("false" as usize)) ||
    s.equals(String.fromCString("FALSE" as usize)) ||
    s.equals(String.fromCString("0" as usize))
  ) {
    return false;
  }
  throw dbErr(ErrorKind.InvalidInput, 0, "db: invalid boolean value" as u8*);
}

function parseDecimalTextToMinorUnits(s: String, decimals: i32): i64 throws Error {
  if (s.len <= 0) {
    throw dbErr(ErrorKind.InvalidInput, 0, "db: empty money text" as u8*);
  }
  let idx: isize = 0;
  let negative = false;
  let first: u8 = 0u8;
  unsafe {
    first = s.data[0];
  }
  if (first == 45u8) {
    negative = true;
    idx = 1;
  } else if (first == 43u8) {
    idx = 1;
  }
  if (idx >= s.len) {
    throw dbErr(ErrorKind.InvalidInput, 0, "db: invalid money text" as u8*);
  }

  let limit: u64 = (9223372036854775808 as u64) if negative else (9223372036854775807 as u64);
  let ten: u64 = 10 as u64;
  let acc: u64 = 0 as u64;
  let sawDigit = false;
  let dotPos: isize = -1;

  while (idx < s.len) {
    let b: u8 = 0u8;
    unsafe {
      b = s.data[idx];
    }
    if (b == 46u8) {
      dotPos = idx;
      idx += 1;
      break;
    }
    if (b < 48u8 || b > 57u8) {
      throw dbErr(ErrorKind.InvalidInput, 0, "db: invalid digit in money text" as u8*);
    }
    sawDigit = true;
    let d = ((b as i32) - 48) as u64;
    if (acc > (limit - d) / ten) {
      throw dbErr(ErrorKind.OutOfBounds, 0, "db: money value overflows i64" as u8*);
    }
    acc = acc * ten + d;
    idx += 1;
  }

  let fracDigits: i32 = 0;
  if (dotPos >= 0) {
    while (idx < s.len) {
      let b: u8 = 0u8;
      unsafe {
        b = s.data[idx];
      }
      if (b < 48u8 || b > 57u8) {
        throw dbErr(ErrorKind.InvalidInput, 0, "db: invalid fractional digit in money text" as u8*);
      }
      sawDigit = true;
      let d = ((b as i32) - 48) as u64;
      if (fracDigits < decimals) {
        if (acc > (limit - d) / ten) {
          throw dbErr(ErrorKind.OutOfBounds, 0, "db: money value overflows i64" as u8*);
        }
        acc = acc * ten + d;
        fracDigits += 1;
      } else if (d != (0 as u64)) {
        throw dbErr(ErrorKind.InvalidInput, 0, "db: money precision exceeds currency minor units" as u8*);
      }
      idx += 1;
    }
  }

  if (!sawDigit) {
    throw dbErr(ErrorKind.InvalidInput, 0, "db: missing digits in money text" as u8*);
  }

  while (fracDigits < decimals) {
    if (acc > limit / ten) {
      throw dbErr(ErrorKind.OutOfBounds, 0, "db: money value overflows i64" as u8*);
    }
    acc = acc * ten;
    fracDigits += 1;
  }

  if (negative) {
    return ((0 as u64) - acc) as i64;
  }
  return acc as i64;
}

export class DbRow {
  columnNames: Vector<String>;
  values: Vector<DbValue>;

  constructor(columnNames: Vector<String>, values: Vector<DbValue>) {
    this.columnNames = columnNames;
    this.values = values;
  }

  columnCount(): isize {
    return this.values.len;
  }

  get(index: isize): DbValue {
    return this.values.get(index);
  }

  findColumn(name: String): isize {
    for (let i: isize = 0; i < this.columnNames.len; i += 1) {
      if (this.columnNames.get(i).equals(name)) {
        return i;
      }
    }
    return -1;
  }

  isNull(index: isize): bool {
    if (index < 0 || index >= this.values.len) return true;
    switch (this.values.get(index)) {
      DbValue.Null => { return true; }
      _ => { return false; }
    }
  }

  private checkIndex(index: isize): void throws Error {
    if (index < 0 || index >= this.values.len) {
      throw dbErr(ErrorKind.OutOfBounds, index as i32, "db: column index out of bounds" as u8*);
    }
  }

  private requireColumn(col: String): isize throws Error {
    let idx = this.findColumn(col);
    if (idx < 0) {
      throw dbErr(ErrorKind.NotFound, 0, "db: column not found" as u8*);
    }
    return idx;
  }

  getInt(index: isize): i64 throws Error {
    this.checkIndex(index);
    switch (this.values.get(index)) {
      DbValue.Int(v) => { return v; }
      DbValue.Bool(b) => { return (1 as i64) if b else (0 as i64); }
      DbValue.Text(s) => { return parseI64(s); }
      _ => { throw dbErr(ErrorKind.InvalidInput, index as i32, "db: expected integer column" as u8*); }
    }
  }

  getOptInt(index: isize): i64? throws Error {
    this.checkIndex(index);
    if (this.isNull(index)) return null;
    return this.getInt(index);
  }

  getFloat(index: isize): f64 throws Error {
    this.checkIndex(index);
    switch (this.values.get(index)) {
      DbValue.Float(v) => { return v; }
      DbValue.Int(v) => { return v as f64; }
      DbValue.Text(s) => { return parseF64(s); }
      _ => { throw dbErr(ErrorKind.InvalidInput, index as i32, "db: expected float column" as u8*); }
    }
  }

  getBool(index: isize): bool throws Error {
    this.checkIndex(index);
    switch (this.values.get(index)) {
      DbValue.Bool(b) => { return b; }
      DbValue.Int(v) => { return v != (0 as i64); }
      DbValue.Text(s) => { return parseBoolText(s); }
      _ => { throw dbErr(ErrorKind.InvalidInput, index as i32, "db: expected boolean column" as u8*); }
    }
  }

  getText(index: isize): String throws Error {
    this.checkIndex(index);
    switch (this.values.get(index)) {
      DbValue.Text(s) => { return s; }
      DbValue.Bytes(buf) => { return buf.toView(); }
      _ => { throw dbErr(ErrorKind.InvalidInput, index as i32, "db: expected text column" as u8*); }
    }
  }

  getOptText(index: isize): String? throws Error {
    this.checkIndex(index);
    if (this.isNull(index)) return null;
    return this.getText(index);
  }

  getMoney(index: isize, currency: Currency): Money throws Error {
    this.checkIndex(index);
    switch (this.values.get(index)) {
      DbValue.Int(v) => { return Money.new(v, currency); }
      DbValue.Text(s) => {
        let minor = parseDecimalTextToMinorUnits(s, currencyMinorUnits(currency));
        return Money.new(minor, currency);
      }
      _ => { throw dbErr(ErrorKind.InvalidInput, index as i32, "db: expected integer or decimal text column for Money" as u8*); }
    }
  }

  getIntByName(col: String): i64 throws Error {
    return this.getInt(this.requireColumn(col));
  }

  getTextByName(col: String): String throws Error {
    return this.getText(this.requireColumn(col));
  }

  getOptTextByName(col: String): String? throws Error {
    return this.getOptText(this.requireColumn(col));
  }

  getBoolByName(col: String): bool throws Error {
    return this.getBool(this.requireColumn(col));
  }

  static fromPgRow(cols: Vector<PgColumnDesc>, row: PgDataRow): DbRow {
    let colNames = new Vector<String>(cols.len if cols.len > 0 else 4);
    for (let i: isize = 0; i < cols.len; i += 1) {
      colNames.push(cols.get(i).name);
    }
    let vals = new Vector<DbValue>(row.len() if row.len() > 0 else 4);
    for (let i: isize = 0; i < row.len(); i += 1) {
      if (row.isNull(i)) {
        vals.push(DbValue.Null);
        continue;
      }
      let opt = row.get(i);
      let raw = opt if opt != null else String.new(0, 0);
      let oid: i32 = 0;
      if (i < cols.len) {
        oid = cols.get(i).typeOid;
      }
      if (oid == PG_OID_BOOL) {
        let parsed = parseBoolText(raw) catch (_e) {
          vals.push(DbValue.Text(raw));
          continue;
        };
        vals.push(DbValue.Bool(parsed));
      } else if (oid == PG_OID_INT2 || oid == PG_OID_INT4 || oid == PG_OID_INT8) {
        let parsed = parseI64(raw) catch (_e) {
          vals.push(DbValue.Text(raw));
          continue;
        };
        vals.push(DbValue.Int(parsed));
      } else if (oid == PG_OID_FLOAT4 || oid == PG_OID_FLOAT8) {
        let parsed = parseF64(raw) catch (_e) {
          vals.push(DbValue.Text(raw));
          continue;
        };
        vals.push(DbValue.Float(parsed));
      } else {
        vals.push(DbValue.Text(raw));
      }
    }
    return new DbRow(colNames, vals);
  }
}

export class DbExecutor {
  dialect(): SqlDialect {
    return SqlDialect.Sqlite;
  }

  execSql(sql: String, params: Vector<DbValue>): i32 throws Error {
    let _s = sql;
    let _p = params;
    throw dbErr(ErrorKind.Unsupported, 0, "db: execSql not implemented" as u8*);
  }

  querySql(sql: String, params: Vector<DbValue>): Vector<DbRow> throws Error {
    let _s = sql;
    let _p = params;
    throw dbErr(ErrorKind.Unsupported, 0, "db: querySql not implemented" as u8*);
  }

  beginTx(): void throws Error {
    throw dbErr(ErrorKind.Unsupported, 0, "db: beginTx not implemented" as u8*);
  }

  commitTx(): void throws Error {
    throw dbErr(ErrorKind.Unsupported, 0, "db: commitTx not implemented" as u8*);
  }

  rollbackTx(): void throws Error {
    throw dbErr(ErrorKind.Unsupported, 0, "db: rollbackTx not implemented" as u8*);
  }

  runInTx(fn: (DbExecutor) => bool): bool throws Error {
    this.beginTx();
    let shouldCommit = false;
    try {
      shouldCommit = fn(this);
    } catch (e) {
      this.rollbackTx() catch (_rbErr) {};
      throw e;
    }
    if (shouldCommit) {
      this.commitTx();
      return true;
    }
    this.rollbackTx();
    return false;
  }
}
