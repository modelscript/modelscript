// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2 verification: SQLite server defaults (WAL / synchronous / foreign_keys / busy_timeout) and runInTransaction.
import { arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { SqliteDatabase, SqliteValue, sqliteIsAvailable } from "../src/db/index";

function s(lit: u8*): String {
  return String.fromCString(lit as usize);
}

function queryCount(db: SqliteDatabase): i64 {
  let stmt = db.prepare(s("SELECT COUNT(*) FROM items;" as u8*)) catch (_e) { return -1 as i64; };
  let rows = stmt.queryAll() catch (_e) {
    stmt.dispose();
    return -1 as i64;
  };
  stmt.dispose();
  if (rows.len != 1) return -1 as i64;
  let val = rows.get(0).get(0);
  switch (val) {
    SqliteValue.Int(v) => { return v; }
    _ => { return -1 as i64; }
  }
}

function queryIntPragma(db: SqliteDatabase, sql: u8*): i64 {
  let stmt = db.prepare(s(sql)) catch (_e) { return -1 as i64; };
  let rows = stmt.queryAll() catch (_e) {
    stmt.dispose();
    return -1 as i64;
  };
  stmt.dispose();
  if (rows.len != 1) return -1 as i64;
  let val = rows.get(0).get(0);
  switch (val) {
    SqliteValue.Int(v) => { return v; }
    _ => { return -1 as i64; }
  }
}

export function test_sqlite_server_defaults_and_busy_timeout(): i32 {
  arenaInit(16);
  if (!sqliteIsAvailable()) return 0;

  let db = SqliteDatabase.openMemory() catch (_e) { return 1; };
  db.configureServerDefaults(5000) catch (_e) {
    db.dispose();
    return 2;
  };
  if (assertEqual(queryIntPragma(db, "PRAGMA busy_timeout;" as u8*), 5000 as i64) != 0) {
    db.dispose();
    return 3;
  }
  if (assertEqual(queryIntPragma(db, "PRAGMA foreign_keys;" as u8*), 1 as i64) != 0) {
    db.dispose();
    return 4;
  }
  if (assertEqual(queryIntPragma(db, "PRAGMA synchronous;" as u8*), 1 as i64) != 0) {
    db.dispose();
    return 5;
  }

  db.setBusyTimeout(2500) catch (_e) {
    db.dispose();
    return 6;
  };
  if (assertEqual(queryIntPragma(db, "PRAGMA busy_timeout;" as u8*), 2500 as i64) != 0) {
    db.dispose();
    return 7;
  }

  db.dispose();
  return 0;
}

export function test_sqlite_run_in_transaction_commit_and_rollback(): i32 {
  arenaInit(16);
  if (!sqliteIsAvailable()) return 0;

  let db = SqliteDatabase.openMemory() catch (_e) { return 1; };
  db.exec(s("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);" as u8*)) catch (_e) {
    db.dispose();
    return 2;
  };

  let committed = db.runInTransaction((tx: SqliteDatabase): bool => {
    tx.exec(s("INSERT INTO items (id, name) VALUES (1, 'alpha');" as u8*)) catch (_e) {
      return false;
    };
    return true;
  }) catch (_e) {
    db.dispose();
    return 3;
  };
  if (assertTrue(committed) != 0) {
    db.dispose();
    return 4;
  }
  if (assertEqual(queryCount(db), 1 as i64) != 0) {
    db.dispose();
    return 5;
  }

  let rolledBack = db.runInTransaction((tx: SqliteDatabase): bool => {
    tx.exec(s("INSERT INTO items (id, name) VALUES (2, 'beta');" as u8*)) catch (_e) {
      return false;
    };
    return false;
  }) catch (_e) {
    db.dispose();
    return 6;
  };
  if (assertFalse(rolledBack) != 0) {
    db.dispose();
    return 7;
  }
  if (assertEqual(queryCount(db), 1 as i64) != 0) {
    db.dispose();
    return 8;
  }

  db.dispose();
  return 0;
}
