// SPDX-License-Identifier: AGPL-3.0-or-later
// SQLite3 C-ABI FFI bindings (`libsqlite3.so.0` / `libsqlite3.so` / `libsqlite3.dylib`).
// Mirrors `gpu/vulkan-ffi.ms`: uses explicit `dlopen`/`dlsym` probing plus typed `@external("sqlite3", ...)`
// declarations so binaries compile and run cleanly even when `libsqlite3` is absent at runtime.
// All raw pointer operations, casts, and FFI calls are strictly `unsafe`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";

export const SQLITE_RTLD_LAZY: i32 = 1;

export const SQLITE_LIB_LINUX_SO0: u8* = "libsqlite3.so.0" as u8*;
export const SQLITE_LIB_LINUX_SO: u8* = "libsqlite3.so" as u8*;
export const SQLITE_LIB_MACOS_DYLIB: u8* = "libsqlite3.dylib" as u8*;

// SQLite3 result codes.
export const SQLITE_OK: i32 = 0;
export const SQLITE_ERROR: i32 = 1;
export const SQLITE_BUSY: i32 = 5;
export const SQLITE_ROW: i32 = 100;
export const SQLITE_DONE: i32 = 101;

// SQLite3 fundamental datatypes.
export const SQLITE_INTEGER: i32 = 1;
export const SQLITE_FLOAT: i32 = 2;
export const SQLITE_TEXT: i32 = 3;
export const SQLITE_BLOB: i32 = 4;
export const SQLITE_NULL: i32 = 5;

// SQLite3 open flags (`sqlite3_open_v2`).
export const SQLITE_OPEN_READONLY: i32 = 1;
export const SQLITE_OPEN_READWRITE: i32 = 2;
export const SQLITE_OPEN_CREATE: i32 = 4;
export const SQLITE_OPEN_URI: i32 = 0x40;
export const SQLITE_OPEN_MEMORY: i32 = 0x80;

// `((sqlite3_destructor_type)-1)`: tells SQLite to make its own private copy immediately.
export const SQLITE_TRANSIENT: usize = (0 as usize) - (1 as usize);

// Dynamic loader imports (`libdl`), matching `gpu/vulkan-ffi.ms`.
@external("dl", "dlopen")
@alloc(NoRetain)
declare function sqlDlopenRaw(path: usize, flags: i32): usize;

@external("dl", "dlsym")
@alloc(NoRetain)
declare function sqlDlsymRaw(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
@alloc(NoRetain)
declare function sqlDlcloseRaw(handle: usize): i32;

// Typed SQLite3 C-ABI imports (`libsqlite3`).
@external("sqlite3", "sqlite3_open_v2")
@alloc(NoRetain)
declare function sqlite3OpenV2Raw(filename: usize, ppDb: usize, flags: i32, zVfs: usize): i32;

@external("sqlite3", "sqlite3_close_v2")
@alloc(NoRetain)
declare function sqlite3CloseV2Raw(db: usize): i32;

@external("sqlite3", "sqlite3_exec")
@alloc(NoRetain)
declare function sqlite3ExecRaw(db: usize, sql: usize, callback: usize, arg: usize, errmsg: usize): i32;

@external("sqlite3", "sqlite3_prepare_v2")
@alloc(NoRetain)
declare function sqlite3PrepareV2Raw(db: usize, zSql: usize, nByte: i32, ppStmt: usize, pzTail: usize): i32;

@external("sqlite3", "sqlite3_step")
@alloc(NoRetain)
declare function sqlite3StepRaw(stmt: usize): i32;

@external("sqlite3", "sqlite3_reset")
@alloc(NoRetain)
declare function sqlite3ResetRaw(stmt: usize): i32;

@external("sqlite3", "sqlite3_finalize")
@alloc(NoRetain)
declare function sqlite3FinalizeRaw(stmt: usize): i32;

@external("sqlite3", "sqlite3_bind_int64")
@alloc(NoRetain)
declare function sqlite3BindInt64Raw(stmt: usize, idx: i32, value: i64): i32;

@external("sqlite3", "sqlite3_bind_double")
@alloc(NoRetain)
declare function sqlite3BindDoubleRaw(stmt: usize, idx: i32, value: f64): i32;

@external("sqlite3", "sqlite3_bind_text")
@alloc(NoRetain)
declare function sqlite3BindTextRaw(stmt: usize, idx: i32, value: usize, nBytes: i32, destructor: usize): i32;

@external("sqlite3", "sqlite3_bind_null")
@alloc(NoRetain)
declare function sqlite3BindNullRaw(stmt: usize, idx: i32): i32;

@external("sqlite3", "sqlite3_column_count")
@alloc(NoRetain)
declare function sqlite3ColumnCountRaw(stmt: usize): i32;

@external("sqlite3", "sqlite3_column_type")
@alloc(NoRetain)
declare function sqlite3ColumnTypeRaw(stmt: usize, col: i32): i32;

@external("sqlite3", "sqlite3_column_int64")
@alloc(NoRetain)
declare function sqlite3ColumnInt64Raw(stmt: usize, col: i32): i64;

@external("sqlite3", "sqlite3_column_double")
@alloc(NoRetain)
declare function sqlite3ColumnDoubleRaw(stmt: usize, col: i32): f64;

@external("sqlite3", "sqlite3_column_text")
@alloc(NoRetain)
declare function sqlite3ColumnTextRaw(stmt: usize, col: i32): usize;

@external("sqlite3", "sqlite3_errmsg")
@alloc(NoRetain)
declare function sqlite3ErrmsgRaw(db: usize): usize;

@external("sqlite3", "sqlite3_changes")
@alloc(NoRetain)
declare function sqlite3ChangesRaw(db: usize): i32;

// Dynamically resolved SQLite3 symbol table returned by `loadSqliteFfi()`.
export struct SqliteFfi {
  dlHandle: usize;
  openV2: usize;
  closeV2: usize;
  exec: usize;
  prepareV2: usize;
  step: usize;
  reset: usize;
  finalize: usize;
  bindInt64: usize;
  bindDouble: usize;
  bindText: usize;
  bindNull: usize;
  columnCount: usize;
  columnType: usize;
  columnInt64: usize;
  columnDouble: usize;
  columnText: usize;
  errmsg: usize;
  changes: usize;

  isLoaded(): bool {
    return this.dlHandle != (0 as usize);
  }

  hasAllSymbols(): bool {
    return this.dlHandle != (0 as usize) &&
      this.openV2 != (0 as usize) &&
      this.closeV2 != (0 as usize) &&
      this.exec != (0 as usize) &&
      this.prepareV2 != (0 as usize) &&
      this.step != (0 as usize) &&
      this.reset != (0 as usize) &&
      this.finalize != (0 as usize) &&
      this.bindInt64 != (0 as usize) &&
      this.bindDouble != (0 as usize) &&
      this.bindText != (0 as usize) &&
      this.bindNull != (0 as usize) &&
      this.columnCount != (0 as usize) &&
      this.columnType != (0 as usize) &&
      this.columnInt64 != (0 as usize) &&
      this.columnDouble != (0 as usize) &&
      this.columnText != (0 as usize) &&
      this.errmsg != (0 as usize) &&
      this.changes != (0 as usize);
  }

  close(): void {
    if (this.dlHandle != (0 as usize)) {
      sqliteDlclose(this.dlHandle);
      this.dlHandle = 0 as usize;
    }
  }
}

export function sqliteDlopen(): usize {
  unsafe {
    let h0 = sqlDlopenRaw(SQLITE_LIB_LINUX_SO0 as usize, SQLITE_RTLD_LAZY);
    if (h0 != (0 as usize)) return h0;
    let h1 = sqlDlopenRaw(SQLITE_LIB_LINUX_SO as usize, SQLITE_RTLD_LAZY);
    if (h1 != (0 as usize)) return h1;
    return sqlDlopenRaw(SQLITE_LIB_MACOS_DYLIB as usize, SQLITE_RTLD_LAZY);
  }
}

export function sqliteFindSymbol(handle: usize, symbolName: u8*): usize {
  if (handle == (0 as usize)) return 0 as usize;
  unsafe {
    return sqlDlsymRaw(handle, symbolName as usize);
  }
}

export function sqliteDlclose(handle: usize): void {
  if (handle == (0 as usize)) return;
  unsafe {
    let _rc = sqlDlcloseRaw(handle);
  }
}

export function sqliteIsAvailable(): bool {
  let h = sqliteDlopen();
  if (h == (0 as usize)) return false;
  let sym = sqliteFindSymbol(h, "sqlite3_open_v2" as u8*);
  sqliteDlclose(h);
  return sym != (0 as usize);
}

function resolveRequiredSymbol(handle: usize, name: u8*): usize throws Error {
  let sym = sqliteFindSymbol(handle, name);
  if (sym == (0 as usize)) {
    throw Error.withMessage(ErrorKind.Unsupported, 0, String.fromCString("sqlite3: missing required symbol" as usize));
  }
  return sym;
}

export function loadSqliteFfi(): SqliteFfi throws Error {
  let h = sqliteDlopen();
  if (h == (0 as usize)) {
    throw Error.withMessage(
      ErrorKind.Unsupported,
      0,
      String.fromCString("sqlite3: shared library not found (tried libsqlite3.so.0, libsqlite3.so, libsqlite3.dylib)" as usize)
    );
  }
  let openV2 = resolveRequiredSymbol(h, "sqlite3_open_v2" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let closeV2 = resolveRequiredSymbol(h, "sqlite3_close_v2" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let exec = resolveRequiredSymbol(h, "sqlite3_exec" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let prepareV2 = resolveRequiredSymbol(h, "sqlite3_prepare_v2" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let step = resolveRequiredSymbol(h, "sqlite3_step" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let reset = resolveRequiredSymbol(h, "sqlite3_reset" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let finalize = resolveRequiredSymbol(h, "sqlite3_finalize" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let bindInt64 = resolveRequiredSymbol(h, "sqlite3_bind_int64" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let bindDouble = resolveRequiredSymbol(h, "sqlite3_bind_double" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let bindText = resolveRequiredSymbol(h, "sqlite3_bind_text" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let bindNull = resolveRequiredSymbol(h, "sqlite3_bind_null" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let columnCount = resolveRequiredSymbol(h, "sqlite3_column_count" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let columnType = resolveRequiredSymbol(h, "sqlite3_column_type" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let columnInt64 = resolveRequiredSymbol(h, "sqlite3_column_int64" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let columnDouble = resolveRequiredSymbol(h, "sqlite3_column_double" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let columnText = resolveRequiredSymbol(h, "sqlite3_column_text" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let errmsg = resolveRequiredSymbol(h, "sqlite3_errmsg" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  let changes = resolveRequiredSymbol(h, "sqlite3_changes" as u8*) catch (e) {
    sqliteDlclose(h);
    throw e;
  };
  return SqliteFfi {
    dlHandle: h,
    openV2: openV2,
    closeV2: closeV2,
    exec: exec,
    prepareV2: prepareV2,
    step: step,
    reset: reset,
    finalize: finalize,
    bindInt64: bindInt64,
    bindDouble: bindDouble,
    bindText: bindText,
    bindNull: bindNull,
    columnCount: columnCount,
    columnType: columnType,
    columnInt64: columnInt64,
    columnDouble: columnDouble,
    columnText: columnText,
    errmsg: errmsg,
    changes: changes,
  };
}

// Thin wrappers over the typed `@external("sqlite3", ...)` declarations.
export function sqliteOpenV2(filename: usize, ppDb: usize, flags: i32, zVfs: usize): i32 {
  unsafe {
    return sqlite3OpenV2Raw(filename, ppDb, flags, zVfs);
  }
}

export function sqliteCloseV2(db: usize): i32 {
  if (db == (0 as usize)) return SQLITE_OK;
  unsafe {
    return sqlite3CloseV2Raw(db);
  }
}

export function sqliteExec(db: usize, sql: usize, callback: usize, arg: usize, errmsg: usize): i32 {
  unsafe {
    return sqlite3ExecRaw(db, sql, callback, arg, errmsg);
  }
}

export function sqlitePrepareV2(db: usize, zSql: usize, nByte: i32, ppStmt: usize, pzTail: usize): i32 {
  unsafe {
    return sqlite3PrepareV2Raw(db, zSql, nByte, ppStmt, pzTail);
  }
}

export function sqliteStep(stmt: usize): i32 {
  unsafe {
    return sqlite3StepRaw(stmt);
  }
}

export function sqliteReset(stmt: usize): i32 {
  unsafe {
    return sqlite3ResetRaw(stmt);
  }
}

export function sqliteFinalize(stmt: usize): i32 {
  if (stmt == (0 as usize)) return SQLITE_OK;
  unsafe {
    return sqlite3FinalizeRaw(stmt);
  }
}

export function sqliteBindInt64(stmt: usize, idx: i32, value: i64): i32 {
  unsafe {
    return sqlite3BindInt64Raw(stmt, idx, value);
  }
}

export function sqliteBindDouble(stmt: usize, idx: i32, value: f64): i32 {
  unsafe {
    return sqlite3BindDoubleRaw(stmt, idx, value);
  }
}

export function sqliteBindText(stmt: usize, idx: i32, value: usize, nBytes: i32, destructor: usize): i32 {
  unsafe {
    return sqlite3BindTextRaw(stmt, idx, value, nBytes, destructor);
  }
}

export function sqliteBindNull(stmt: usize, idx: i32): i32 {
  unsafe {
    return sqlite3BindNullRaw(stmt, idx);
  }
}

export function sqliteColumnCount(stmt: usize): i32 {
  unsafe {
    return sqlite3ColumnCountRaw(stmt);
  }
}

export function sqliteColumnType(stmt: usize, col: i32): i32 {
  unsafe {
    return sqlite3ColumnTypeRaw(stmt, col);
  }
}

export function sqliteColumnInt64(stmt: usize, col: i32): i64 {
  unsafe {
    return sqlite3ColumnInt64Raw(stmt, col);
  }
}

export function sqliteColumnDouble(stmt: usize, col: i32): f64 {
  unsafe {
    return sqlite3ColumnDoubleRaw(stmt, col);
  }
}

export function sqliteColumnText(stmt: usize, col: i32): usize {
  unsafe {
    return sqlite3ColumnTextRaw(stmt, col);
  }
}

export function sqliteErrmsg(db: usize): usize {
  if (db == (0 as usize)) return 0 as usize;
  unsafe {
    return sqlite3ErrmsgRaw(db);
  }
}

export function sqliteChanges(db: usize): i32 {
  if (db == (0 as usize)) return 0;
  unsafe {
    return sqlite3ChangesRaw(db);
  }
}
