// SPDX-License-Identifier: AGPL-3.0-or-later
// Strictly parameterized SQL query builders (`@modelscript/std/db/query-builder`).
// All literal values are emitted exclusively as `?` placeholders paired with `params: Vector<SqliteValue>`.
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { SqliteValue } from "./sqlite";

export class SqlQuery {
  sql: String;
  params: Vector<SqliteValue>;

  constructor(sql: String, params: Vector<SqliteValue>) {
    this.sql = sql;
    this.params = params;
  }
}

class WhereClause {
  column: String;
  op: String;
  value: SqliteValue;

  constructor(column: String, op: String, value: SqliteValue) {
    this.column = column;
    this.op = op;
    this.value = value;
  }
}

class ColumnAssignment {
  column: String;
  value: SqliteValue;

  constructor(column: String, value: SqliteValue) {
    this.column = column;
    this.value = value;
  }
}

function appendWhereClauses(buf: StringBuffer, wheres: Vector<WhereClause>, params: Vector<SqliteValue>): void {
  if (wheres.len <= 0) return;
  buf.append(String.fromCString(" WHERE " as usize));
  for (let i: isize = 0; i < wheres.len; i += 1) {
    if (i > 0) buf.append(String.fromCString(" AND " as usize));
    let w = wheres.get(i);
    buf.append(w.column);
    buf.appendByte(32);
    buf.append(w.op);
    buf.append(String.fromCString(" ?" as usize));
    params.push(w.value);
  }
}

export class SelectBuilder {
  table: String;
  columns: Vector<String>;
  wheres: Vector<WhereClause>;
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
    this.wheres = new Vector<WhereClause>(4);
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

  whereEq(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString("=" as usize), value));
    return this;
  }

  whereGt(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString(">" as usize), value));
    return this;
  }

  whereLt(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString("<" as usize), value));
    return this;
  }

  whereNeq(column: String, value: SqliteValue): SelectBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString("!=" as usize), value));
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

  build(): SqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<SqliteValue>(this.wheres.len + 2);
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
    appendWhereClauses(buf, this.wheres, params);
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
      buf.append(String.fromCString(" LIMIT ?" as usize));
      params.push(SqliteValue.Int(this.limitValue));
    }
    if (this.hasOffset) {
      buf.append(String.fromCString(" OFFSET ?" as usize));
      params.push(SqliteValue.Int(this.offsetValue));
    }
    return new SqlQuery(buf.toString(), params);
  }
}

export class InsertBuilder {
  table: String;
  assignments: Vector<ColumnAssignment>;

  constructor(table: String) {
    this.table = table;
    this.assignments = new Vector<ColumnAssignment>(4);
  }

  value(column: String, val: SqliteValue): InsertBuilder {
    this.assignments.push(new ColumnAssignment(column, val));
    return this;
  }

  set(column: String, val: SqliteValue): InsertBuilder {
    return this.value(column, val);
  }

  build(): SqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<SqliteValue>(this.assignments.len);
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
      buf.appendByte(63); // '?'
      params.push(this.assignments.get(i).value);
    }
    buf.appendByte(41); // ')'
    return new SqlQuery(buf.toString(), params);
  }
}

export class UpdateBuilder {
  table: String;
  assignments: Vector<ColumnAssignment>;
  wheres: Vector<WhereClause>;

  constructor(table: String) {
    this.table = table;
    this.assignments = new Vector<ColumnAssignment>(4);
    this.wheres = new Vector<WhereClause>(4);
  }

  set(column: String, val: SqliteValue): UpdateBuilder {
    this.assignments.push(new ColumnAssignment(column, val));
    return this;
  }

  value(column: String, val: SqliteValue): UpdateBuilder {
    return this.set(column, val);
  }

  whereEq(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString("=" as usize), value));
    return this;
  }

  whereGt(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString(">" as usize), value));
    return this;
  }

  whereLt(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString("<" as usize), value));
    return this;
  }

  whereNeq(column: String, value: SqliteValue): UpdateBuilder {
    this.wheres.push(new WhereClause(column, String.fromCString("!=" as usize), value));
    return this;
  }

  build(): SqlQuery {
    let buf = new StringBuffer(64);
    let params = new Vector<SqliteValue>(this.assignments.len + this.wheres.len);
    buf.append(String.fromCString("UPDATE " as usize));
    buf.append(this.table);
    buf.append(String.fromCString(" SET " as usize));
    for (let i: isize = 0; i < this.assignments.len; i += 1) {
      if (i > 0) buf.append(String.fromCString(", " as usize));
      let a = this.assignments.get(i);
      buf.append(a.column);
      buf.append(String.fromCString(" = ?" as usize));
      params.push(a.value);
    }
    appendWhereClauses(buf, this.wheres, params);
    return new SqlQuery(buf.toString(), params);
  }
}
