// SPDX-License-Identifier: AGPL-3.0-or-later
// Strictly parameterized dual-dialect SQL query builders (`@modelscript/std/db/query-builder`).
// Emits `?` placeholders for `SqlDialect.Sqlite` and `$1`, `$2`, ... for `SqlDialect.Postgres`.
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { SqliteValue } from "./sqlite";
import { DbValue, SqlDialect, dbValueFromSqlite, dbValueToSqlite } from "./value";

export class SqlQuery {
  sql: String;
  params: Vector<SqliteValue>;

  constructor(sql: String, params: Vector<SqliteValue>) {
    this.sql = sql;
    this.params = params;
  }
}

export class DialectSqlQuery {
  sql: String;
  params: Vector<DbValue>;
  dialect: SqlDialect;

  constructor(sql: String, params: Vector<DbValue>, dialect: SqlDialect) {
    this.sql = sql;
    this.params = params;
    this.dialect = dialect;
  }
}

const WHERE_KIND_CMP: i32 = 0;
const WHERE_KIND_IN: i32 = 1;
const WHERE_KIND_NULL: i32 = 2;
const WHERE_KIND_NOT_NULL: i32 = 3;

const CONFLICT_NONE: i32 = 0;
const CONFLICT_DO_NOTHING: i32 = 1;
const CONFLICT_DO_UPDATE: i32 = 2;

class WhereClause {
  kind: i32;
  column: String;
  op: String;
  value: DbValue;
  inValues: Vector<DbValue>;

  constructor(kind: i32, column: String, op: String, value: DbValue, inValues: Vector<DbValue>) {
    this.kind = kind;
    this.column = column;
    this.op = op;
    this.value = value;
    this.inValues = inValues;
  }

  static cmp(column: String, op: String, value: DbValue): WhereClause {
    return new WhereClause(WHERE_KIND_CMP, column, op, value, new Vector<DbValue>(0));
  }

  static inList(column: String, vals: Vector<DbValue>): WhereClause {
    return new WhereClause(WHERE_KIND_IN, column, String.new(0, 0), DbValue.Null, vals);
  }

  static isNull(column: String): WhereClause {
    return new WhereClause(WHERE_KIND_NULL, column, String.new(0, 0), DbValue.Null, new Vector<DbValue>(0));
  }

  static isNotNull(column: String): WhereClause {
    return new WhereClause(WHERE_KIND_NOT_NULL, column, String.new(0, 0), DbValue.Null, new Vector<DbValue>(0));
  }
}

class JoinClause {
  kind: String;
  table: String;
  onExpr: String;

  constructor(kind: String, table: String, onExpr: String) {
    this.kind = kind;
    this.table = table;
    this.onExpr = onExpr;
  }
}

class ColumnAssignment {
  column: String;
  value: DbValue;

  constructor(column: String, value: DbValue) {
    this.column = column;
    this.value = value;
  }
}

function appendPlaceholder(buf: StringBuffer, dialect: SqlDialect, params: Vector<DbValue>, val: DbValue): void {
  params.push(val);
  if (dialect == SqlDialect.Postgres) {
    buf.appendByte(36); // '$'
    buf.appendI32(params.len as i32);
  } else {
    buf.appendByte(63); // '?'
  }
}

function appendWhereClauses(
  buf: StringBuffer,
  wheres: Vector<WhereClause>,
  dialect: SqlDialect,
  params: Vector<DbValue>
): void {
  if (wheres.len <= 0) return;
  buf.append(String.fromCString(" WHERE " as usize));
  for (let i: isize = 0; i < wheres.len; i += 1) {
    if (i > 0) buf.append(String.fromCString(" AND " as usize));
    let w = wheres.get(i);
    if (w.kind == WHERE_KIND_CMP) {
      buf.append(w.column);
      buf.appendByte(32);
      buf.append(w.op);
      buf.appendByte(32);
      appendPlaceholder(buf, dialect, params, w.value);
    } else if (w.kind == WHERE_KIND_IN) {
      if (w.inValues.len <= 0) {
        buf.append(String.fromCString("1 = 0" as usize));
      } else {
        buf.append(w.column);
        buf.append(String.fromCString(" IN (" as usize));
        for (let j: isize = 0; j < w.inValues.len; j += 1) {
          if (j > 0) buf.append(String.fromCString(", " as usize));
          appendPlaceholder(buf, dialect, params, w.inValues.get(j));
        }
        buf.appendByte(41); // ')'
      }
    } else if (w.kind == WHERE_KIND_NULL) {
      buf.append(w.column);
      buf.append(String.fromCString(" IS NULL" as usize));
    } else if (w.kind == WHERE_KIND_NOT_NULL) {
      buf.append(w.column);
      buf.append(String.fromCString(" IS NOT NULL" as usize));
    }
  }
}

function toLegacySqlQuery(dq: DialectSqlQuery): SqlQuery {
  let out = new Vector<SqliteValue>(dq.params.len);
  for (let i: isize = 0; i < dq.params.len; i += 1) {
    out.push(dbValueToSqlite(dq.params.get(i)));
  }
  return new SqlQuery(dq.sql, out);
}

export class SelectBuilder {
  table: String;
  columns: Vector<String>;
  joins: Vector<JoinClause>;
  wheres: Vector<WhereClause>;
  groupBys: Vector<String>;
  orderColumn: String;
  orderDesc: bool;
  hasOrder: bool;
  limitValue: i64;
  hasLimit: bool;
  offsetValue: i64;
  hasOffset: bool;

  constructor(table: String) {
    this.table = table;
    this.columns = new Vector<String>(4);
    this.joins = new Vector<JoinClause>(2);
    this.wheres = new Vector<WhereClause>(4);
    this.groupBys = new Vector<String>(2);
    this.orderColumn = String.new(0, 0);
    this.orderDesc = false;
    this.hasOrder = false;
    this.limitValue = 0;
    this.hasLimit = false;
    this.offsetValue = 0;
    this.hasOffset = false;
  }

  select(column: String): SelectBuilder {
    this.columns.push(column);
    return this;
  }

  selectColumns(cols: Vector<String>): SelectBuilder {
    for (let i: isize = 0; i < cols.len; i += 1) {
      this.columns.push(cols.get(i));
    }
    return this;
  }

  innerJoin(table: String, onExpr: String): SelectBuilder {
    this.joins.push(new JoinClause(String.fromCString("INNER JOIN" as usize), table, onExpr));
    return this;
  }

  leftJoin(table: String, onExpr: String): SelectBuilder {
    this.joins.push(new JoinClause(String.fromCString("LEFT JOIN" as usize), table, onExpr));
    return this;
  }

  whereEq(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("=" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereGt(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString(">" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereLt(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("<" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereNeq(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("!=" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereDb(column: String, op: String, value: DbValue): SelectBuilder {
    this.wheres.push(WhereClause.cmp(column, op, value));
    return this;
  }

  whereIn(column: String, vals: Vector<DbValue>): SelectBuilder {
    this.wheres.push(WhereClause.inList(column, vals));
    return this;
  }

  whereNull(column: String): SelectBuilder {
    this.wheres.push(WhereClause.isNull(column));
    return this;
  }

  whereNotNull(column: String): SelectBuilder {
    this.wheres.push(WhereClause.isNotNull(column));
    return this;
  }

  groupBy(column: String): SelectBuilder {
    this.groupBys.push(column);
    return this;
  }

  orderBy(column: String, descending: bool = false): SelectBuilder {
    this.orderColumn = column;
    this.orderDesc = descending;
    this.hasOrder = true;
    return this;
  }

  limit(count: i64): SelectBuilder {
    this.limitValue = count;
    this.hasLimit = true;
    return this;
  }

  offset(count: i64): SelectBuilder {
    this.offsetValue = count;
    this.hasOffset = true;
    return this;
  }

  buildFor(dialect: SqlDialect): DialectSqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<DbValue>(this.wheres.len + 2);
    buf.append(String.fromCString("SELECT " as usize));
    if (this.columns.len <= 0) {
      buf.appendByte(42); // '*'
    } else {
      for (let i: isize = 0; i < this.columns.len; i += 1) {
        if (i > 0) buf.append(String.fromCString(", " as usize));
        buf.append(this.columns.get(i));
      }
    }
    buf.append(String.fromCString(" FROM " as usize));
    buf.append(this.table);
    for (let i: isize = 0; i < this.joins.len; i += 1) {
      let j = this.joins.get(i);
      buf.appendByte(32);
      buf.append(j.kind);
      buf.appendByte(32);
      buf.append(j.table);
      buf.append(String.fromCString(" ON " as usize));
      buf.append(j.onExpr);
    }
    appendWhereClauses(buf, this.wheres, dialect, params);
    if (this.groupBys.len > 0) {
      buf.append(String.fromCString(" GROUP BY " as usize));
      for (let i: isize = 0; i < this.groupBys.len; i += 1) {
        if (i > 0) buf.append(String.fromCString(", " as usize));
        buf.append(this.groupBys.get(i));
      }
    }
    if (this.hasOrder) {
      buf.append(String.fromCString(" ORDER BY " as usize));
      buf.append(this.orderColumn);
      if (this.orderDesc) {
        buf.append(String.fromCString(" DESC" as usize));
      } else {
        buf.append(String.fromCString(" ASC" as usize));
      }
    }
    if (this.hasLimit) {
      buf.append(String.fromCString(" LIMIT " as usize));
      appendPlaceholder(buf, dialect, params, DbValue.Int(this.limitValue));
    }
    if (this.hasOffset) {
      buf.append(String.fromCString(" OFFSET " as usize));
      appendPlaceholder(buf, dialect, params, DbValue.Int(this.offsetValue));
    }
    return new DialectSqlQuery(buf.toString(), params, dialect);
  }

  build(): SqlQuery {
    return toLegacySqlQuery(this.buildFor(SqlDialect.Sqlite));
  }
}

export class InsertBuilder {
  table: String;
  assignments: Vector<ColumnAssignment>;
  conflictMode: i32;
  conflictTarget: String;
  conflictUpdateCols: Vector<String>;
  returningCols: String;
  hasReturning: bool;

  constructor(table: String) {
    this.table = table;
    this.assignments = new Vector<ColumnAssignment>(4);
    this.conflictMode = CONFLICT_NONE;
    this.conflictTarget = String.new(0, 0);
    this.conflictUpdateCols = new Vector<String>(0);
    this.returningCols = String.new(0, 0);
    this.hasReturning = false;
  }

  value(column: String, val: SqliteValue): InsertBuilder {
    this.assignments.push(new ColumnAssignment(column, dbValueFromSqlite(val)));
    return this;
  }

  set(column: String, val: SqliteValue): InsertBuilder {
    return this.value(column, val);
  }

  setDb(column: String, value: DbValue): InsertBuilder {
    this.assignments.push(new ColumnAssignment(column, value));
    return this;
  }

  onConflictDoNothing(targetCols: String): InsertBuilder {
    this.conflictMode = CONFLICT_DO_NOTHING;
    this.conflictTarget = targetCols;
    return this;
  }

  onConflictDoUpdate(targetCols: String, updateCols: Vector<String>): InsertBuilder {
    this.conflictMode = CONFLICT_DO_UPDATE;
    this.conflictTarget = targetCols;
    this.conflictUpdateCols = updateCols;
    return this;
  }

  returning(cols: String): InsertBuilder {
    this.returningCols = cols;
    this.hasReturning = true;
    return this;
  }

  buildFor(dialect: SqlDialect): DialectSqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<DbValue>(this.assignments.len);
    buf.append(String.fromCString("INSERT INTO " as usize));
    buf.append(this.table);
    buf.append(String.fromCString(" (" as usize));
    for (let i: isize = 0; i < this.assignments.len; i += 1) {
      if (i > 0) buf.append(String.fromCString(", " as usize));
      buf.append(this.assignments.get(i).column);
    }
    buf.append(String.fromCString(") VALUES (" as usize));
    for (let i: isize = 0; i < this.assignments.len; i += 1) {
      if (i > 0) buf.append(String.fromCString(", " as usize));
      appendPlaceholder(buf, dialect, params, this.assignments.get(i).value);
    }
    buf.appendByte(41); // ')'
    if (this.conflictMode == CONFLICT_DO_NOTHING) {
      buf.append(String.fromCString(" ON CONFLICT" as usize));
      if (!this.conflictTarget.isEmpty()) {
        buf.append(String.fromCString(" (" as usize));
        buf.append(this.conflictTarget);
        buf.appendByte(41); // ')'
      }
      buf.append(String.fromCString(" DO NOTHING" as usize));
    } else if (this.conflictMode == CONFLICT_DO_UPDATE) {
      buf.append(String.fromCString(" ON CONFLICT (" as usize));
      buf.append(this.conflictTarget);
      buf.append(String.fromCString(") DO UPDATE SET " as usize));
      for (let i: isize = 0; i < this.conflictUpdateCols.len; i += 1) {
        if (i > 0) buf.append(String.fromCString(", " as usize));
        let col = this.conflictUpdateCols.get(i);
        buf.append(col);
        buf.append(String.fromCString(" = EXCLUDED." as usize));
        buf.append(col);
      }
    }
    if (this.hasReturning && !this.returningCols.isEmpty()) {
      buf.append(String.fromCString(" RETURNING " as usize));
      buf.append(this.returningCols);
    }
    return new DialectSqlQuery(buf.toString(), params, dialect);
  }

  build(): SqlQuery {
    return toLegacySqlQuery(this.buildFor(SqlDialect.Sqlite));
  }
}

export class UpdateBuilder {
  table: String;
  assignments: Vector<ColumnAssignment>;
  wheres: Vector<WhereClause>;
  returningCols: String;
  hasReturning: bool;

  constructor(table: String) {
    this.table = table;
    this.assignments = new Vector<ColumnAssignment>(4);
    this.wheres = new Vector<WhereClause>(4);
    this.returningCols = String.new(0, 0);
    this.hasReturning = false;
  }

  set(column: String, val: SqliteValue): UpdateBuilder {
    this.assignments.push(new ColumnAssignment(column, dbValueFromSqlite(val)));
    return this;
  }

  value(column: String, val: SqliteValue): UpdateBuilder {
    return this.set(column, val);
  }

  setDb(column: String, value: DbValue): UpdateBuilder {
    this.assignments.push(new ColumnAssignment(column, value));
    return this;
  }

  whereEq(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("=" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereGt(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString(">" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereLt(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("<" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereNeq(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("!=" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereDb(column: String, op: String, value: DbValue): UpdateBuilder {
    this.wheres.push(WhereClause.cmp(column, op, value));
    return this;
  }

  returning(cols: String): UpdateBuilder {
    this.returningCols = cols;
    this.hasReturning = true;
    return this;
  }

  buildFor(dialect: SqlDialect): DialectSqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<DbValue>(this.assignments.len + this.wheres.len);
    buf.append(String.fromCString("UPDATE " as usize));
    buf.append(this.table);
    buf.append(String.fromCString(" SET " as usize));
    for (let i: isize = 0; i < this.assignments.len; i += 1) {
      if (i > 0) buf.append(String.fromCString(", " as usize));
      let a = this.assignments.get(i);
      buf.append(a.column);
      buf.append(String.fromCString(" = " as usize));
      appendPlaceholder(buf, dialect, params, a.value);
    }
    appendWhereClauses(buf, this.wheres, dialect, params);
    if (this.hasReturning && !this.returningCols.isEmpty()) {
      buf.append(String.fromCString(" RETURNING " as usize));
      buf.append(this.returningCols);
    }
    return new DialectSqlQuery(buf.toString(), params, dialect);
  }

  build(): SqlQuery {
    return toLegacySqlQuery(this.buildFor(SqlDialect.Sqlite));
  }
}

export class DeleteBuilder {
  table: String;
  wheres: Vector<WhereClause>;
  returningCols: String;
  hasReturning: bool;

  constructor(table: String) {
    this.table = table;
    this.wheres = new Vector<WhereClause>(4);
    this.returningCols = String.new(0, 0);
    this.hasReturning = false;
  }

  whereEq(column: String, value: SqliteValue): DeleteBuilder {
    this.wheres.push(WhereClause.cmp(column, String.fromCString("=" as usize), dbValueFromSqlite(value)));
    return this;
  }

  whereDb(column: String, op: String, value: DbValue): DeleteBuilder {
    this.wheres.push(WhereClause.cmp(column, op, value));
    return this;
  }

  whereNull(column: String): DeleteBuilder {
    this.wheres.push(WhereClause.isNull(column));
    return this;
  }

  returning(cols: String): DeleteBuilder {
    this.returningCols = cols;
    this.hasReturning = true;
    return this;
  }

  buildFor(dialect: SqlDialect): DialectSqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<DbValue>(this.wheres.len);
    buf.append(String.fromCString("DELETE FROM " as usize));
    buf.append(this.table);
    appendWhereClauses(buf, this.wheres, dialect, params);
    if (this.hasReturning && !this.returningCols.isEmpty()) {
      buf.append(String.fromCString(" RETURNING " as usize));
      buf.append(this.returningCols);
    }
    return new DialectSqlQuery(buf.toString(), params, dialect);
  }
}
