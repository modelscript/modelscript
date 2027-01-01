// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight TOML parser and document (`@modelscript/std/data/toml`).
// Supports strings, integers, floats, booleans, arrays, `[table]` headers, and `#` comments.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Arena } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { parseF64, parseI64 } from "@modelscript/std/text/parse";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

export enum TomlKind {
  Str = 0,
  Int = 1,
  Float = 2,
  Bool = 3,
  Array = 4,
  DateTime = 5,
}

export struct TomlValue {
  intVal: i64;
  floatVal: f64;
  strVal: String;
  arrVal: Vector<TomlValue>;
  kind: TomlKind;
  boolVal: bool;

  fromStr(s: String): TomlValue {
    return TomlValue {
      kind: TomlKind.Str,
      strVal: s,
      intVal: 0 as i64,
      floatVal: 0.0,
      boolVal: false,
      arrVal: 0 as Vector<TomlValue>,
    };
  }

  fromInt(n: i64): TomlValue {
    return TomlValue {
      kind: TomlKind.Int,
      strVal: String.new(0, 0),
      intVal: n,
      floatVal: 0.0,
      boolVal: false,
      arrVal: 0 as Vector<TomlValue>,
    };
  }

  fromFloat(x: f64): TomlValue {
    return TomlValue {
      kind: TomlKind.Float,
      strVal: String.new(0, 0),
      intVal: 0 as i64,
      floatVal: x,
      boolVal: false,
      arrVal: 0 as Vector<TomlValue>,
    };
  }

  fromBool(b: bool): TomlValue {
    return TomlValue {
      kind: TomlKind.Bool,
      strVal: String.new(0, 0),
      intVal: 0 as i64,
      floatVal: 0.0,
      boolVal: b,
      arrVal: 0 as Vector<TomlValue>,
    };
  }

  fromArray(items: Vector<TomlValue>): TomlValue {
    return TomlValue {
      kind: TomlKind.Array,
      strVal: String.new(0, 0),
      intVal: 0 as i64,
      floatVal: 0.0,
      boolVal: false,
      arrVal: items,
    };
  }

  fromDateTime(s: String): TomlValue {
    return TomlValue {
      kind: TomlKind.DateTime,
      strVal: s,
      intVal: 0 as i64,
      floatVal: 0.0,
      boolVal: false,
      arrVal: 0 as Vector<TomlValue>,
    };
  }
}

class TomlTable {
  name: String;
  keyIndex: HashMap<String, isize>;
  keys: Vector<String>;
  kinds: Vector<i32>;
  strs: Vector<String>;
  ints: Vector<i64>;
  floats: Vector<f64>;
  bools: Vector<u8>;
  arrs: Vector<usize>;

  constructor(name: String) {
    this.name = name;
    this.keyIndex = new HashMap<String, isize>(8);
    this.keys = new Vector<String>(8);
    this.kinds = new Vector<i32>(8);
    this.strs = new Vector<String>(8);
    this.ints = new Vector<i64>(8);
    this.floats = new Vector<f64>(8);
    this.bools = new Vector<u8>(8);
    this.arrs = new Vector<usize>(8);
  }

  // All fields are arena-backed; explicit no-op prevents auto-synthesized destructor
  // from calling Heap.deallocate on arena pointers.
  destructor(): void {}
}

export class TomlDocument {
  private tableIndex: HashMap<String, isize>;
  private tableList: Vector<usize>;
  private arrayTableCounts: HashMap<String, i32>;

  constructor() {
    this.tableIndex = new HashMap<String, isize>(8);
    this.tableList = new Vector<usize>(8);
    this.arrayTableCounts = new HashMap<String, i32>(4);
  }

  // Returns the number of `[[name]]` array-of-tables entries parsed.
  arrayTableCount(name: String): i32 {
    return this.arrayTableCounts.getOr(name, 0);
  }

  // Returns the internal table name (`"name#idx"`) for the `idx`-th `[[name]]` entry.
  arrayTableName(name: String, idx: i32): String {
    let b = new ByteBuffer(name.len + 16);
    b.writeView(name);
    b.writeByte(35); // '#'
    b.writeDecimalI32(idx);
    return b.toView();
  }

  registerArrayTable(name: String): String {
    let n = this.arrayTableCounts.getOr(name, 0);
    this.arrayTableCounts.put(name, n + 1);
    let indexed = this.arrayTableName(name, n);
    let _ = this.getOrCreateTable(indexed);
    return indexed;
  }

  // All fields are arena-backed; explicit no-op prevents auto-synthesized destructor
  // from calling Heap.deallocate on arena pointers.
  destructor(): void {}

  private tableAt(idx: isize): TomlTable {
    unsafe {
      return this.tableList.get(idx) as TomlTable;
    }
  }

  private arrayAt(tbl: TomlTable, slot: isize): Vector<TomlValue> {
    unsafe {
      return tbl.arrs.get(slot) as Vector<TomlValue>;
    }
  }

  private getOrCreateTable(table: String): TomlTable {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx >= 0) {
      return this.tableAt(idx);
    }
    let tbl = new TomlTable(table);
    let newIdx = this.tableList.len;
    this.tableList.push(tbl as usize);
    this.tableIndex.put(table, newIdx);
    return tbl;
  }

  set(table: String, key: String, value: TomlValue): void {
    let tbl = this.getOrCreateTable(table);
    let slot = tbl.keyIndex.getOr(key, -1);
    let bVal: u8 = 0u8;
    if (value.boolVal) bVal = 1u8;
    if (slot < 0) {
      let newSlot = tbl.keys.len;
      tbl.keys.push(key);
      tbl.kinds.push(value.kind as i32);
      tbl.strs.push(value.strVal);
      tbl.ints.push(value.intVal);
      tbl.floats.push(value.floatVal);
      tbl.bools.push(bVal);
      tbl.arrs.push(value.arrVal as usize);
      tbl.keyIndex.put(key, newSlot);
      return;
    }
    tbl.kinds.set(slot, value.kind as i32);
    tbl.strs.set(slot, value.strVal);
    tbl.ints.set(slot, value.intVal);
    tbl.floats.set(slot, value.floatVal);
    tbl.bools.set(slot, bVal);
    tbl.arrs.set(slot, value.arrVal as usize);
  }

  private ensureSlot(table: String, key: String): isize {
    let tbl = this.getOrCreateTable(table);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot >= 0) return slot;
    let newSlot = tbl.keys.len;
    tbl.keys.push(key);
    tbl.kinds.push(0);
    tbl.strs.push(String.new(0, 0));
    tbl.ints.push(0 as i64);
    tbl.floats.push(0.0);
    tbl.bools.push(0u8);
    tbl.arrs.push(0);
    tbl.keyIndex.put(key, newSlot);
    return newSlot;
  }

  setStr(table: String, key: String, v: String): void {
    let slot = this.ensureSlot(table, key);
    let tbl = this.tableAt(this.tableIndex.getOr(table, 0));
    tbl.kinds.set(slot, TomlKind.Str as i32);
    tbl.strs.set(slot, v);
  }

  setInt(table: String, key: String, v: i64): void {
    let slot = this.ensureSlot(table, key);
    let tbl = this.tableAt(this.tableIndex.getOr(table, 0));
    tbl.kinds.set(slot, TomlKind.Int as i32);
    tbl.ints.set(slot, v);
  }

  setFloat(table: String, key: String, v: f64): void {
    let slot = this.ensureSlot(table, key);
    let tbl = this.tableAt(this.tableIndex.getOr(table, 0));
    tbl.kinds.set(slot, TomlKind.Float as i32);
    tbl.floats.set(slot, v);
  }

  setBool(table: String, key: String, v: bool): void {
    let slot = this.ensureSlot(table, key);
    let tbl = this.tableAt(this.tableIndex.getOr(table, 0));
    tbl.kinds.set(slot, TomlKind.Bool as i32);
    let bVal: u8 = 0u8;
    if (v) bVal = 1u8;
    tbl.bools.set(slot, bVal);
  }

  setArray(table: String, key: String, v: Vector<TomlValue>): void {
    let slot = this.ensureSlot(table, key);
    let tbl = this.tableAt(this.tableIndex.getOr(table, 0));
    tbl.kinds.set(slot, TomlKind.Array as i32);
    tbl.arrs.set(slot, v as usize);
  }

  setDateTime(table: String, key: String, v: String): void {
    let slot = this.ensureSlot(table, key);
    let tbl = this.tableAt(this.tableIndex.getOr(table, 0));
    tbl.kinds.set(slot, TomlKind.DateTime as i32);
    tbl.strs.set(slot, v);
  }

  getDateTime(table: String, key: String): String? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    if (tbl.kinds.get(slot) != (TomlKind.DateTime as i32)) return null;
    return tbl.strs.get(slot);
  }

  get(table: String, key: String): TomlValue? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    return TomlValue {
      intVal: tbl.ints.get(slot),
      floatVal: tbl.floats.get(slot),
      strVal: tbl.strs.get(slot),
      arrVal: this.arrayAt(tbl, slot),
      kind: tbl.kinds.get(slot) as TomlKind,
      boolVal: tbl.bools.get(slot) != 0u8,
    };
  }

  has(table: String, key: String): bool {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return false;
    let tbl = this.tableAt(idx);
    return tbl.keyIndex.contains(key);
  }

  getStr(table: String, key: String): String? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    if (tbl.kinds.get(slot) != (TomlKind.Str as i32)) return null;
    return tbl.strs.get(slot);
  }

  getInt(table: String, key: String): i64? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    if (tbl.kinds.get(slot) != (TomlKind.Int as i32)) return null;
    return tbl.ints.get(slot);
  }

  getFloat(table: String, key: String): f64? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    if (tbl.kinds.get(slot) != (TomlKind.Float as i32)) return null;
    return tbl.floats.get(slot);
  }

  getBool(table: String, key: String): bool? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    if (tbl.kinds.get(slot) != (TomlKind.Bool as i32)) return null;
    let res: bool = tbl.bools.get(slot) != 0u8;
    return res;
  }

  getArray(table: String, key: String): Vector<TomlValue>? {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return null;
    let tbl = this.tableAt(idx);
    let slot = tbl.keyIndex.getOr(key, -1);
    if (slot < 0) return null;
    if (tbl.kinds.get(slot) != (TomlKind.Array as i32)) return null;
    return this.arrayAt(tbl, slot);
  }

  tableKeys(table: String): Vector<String> {
    let idx = this.tableIndex.getOr(table, -1);
    if (idx < 0) return new Vector<String>(0);
    let tbl = this.tableAt(idx);
    let src = tbl.keys;
    let out = new Vector<String>(src.len);
    for (let i: isize = 0; i < src.len; i += 1) {
      out.push(src.get(i));
    }
    return out;
  }

  tables(): Vector<String> {
    let out = new Vector<String>(this.tableList.len);
    for (let i: isize = 0; i < this.tableList.len; i += 1) {
      let tbl = this.tableAt(i);
      out.push(tbl.name);
    }
    return out;
  }
}

const MAX_TOML_DEPTH: i32 = 64;

function tomlErr(line: i32, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, line, String.fromCString(msg as usize));
}

function newTomlArrayVec(cap: isize): Vector<TomlValue> {
  let c: isize = cap if cap >= 8 else 8;
  unsafe {
    let v = Arena.allocate(sizeof(Vector<TomlValue>)) as Vector<TomlValue>;
    v.data = Arena.allocate((c as usize) * (sizeof(TomlValue) as usize)) as TomlValue*;
    v.len = 0;
    v.cap = c;
    v.backingHeap = false;
    return v;
  }
}

function isBareKeyChar(c: u8): bool {
  return (c >= 97u8 && c <= 122u8) ||
    (c >= 65u8 && c <= 90u8) ||
    (c >= 48u8 && c <= 57u8) ||
    c == 95u8 ||
    c == 45u8;
}

function isDigitByte(c: u8): bool {
  return c >= 48u8 && c <= 57u8;
}

function isInlineWs(c: u8): bool {
  return c == 32u8 || c == 9u8;
}

class TomlParser {
  data: u8*;
  len: isize;
  pos: isize;
  line: i32;
  depth: i32;
  doc: TomlDocument;

  constructor(text: String) {
    this.data = text.data;
    this.len = text.len;
    this.pos = 0;
    this.line = 1;
    this.depth = 0;
    this.doc = new TomlDocument();
  }

  private peek(): i32 {
    if (this.pos >= this.len) return -1;
    return byteAt(this.data, this.pos) as i32;
  }

  private skipInlineWs(): void {
    while (this.pos < this.len && isInlineWs(byteAt(this.data, this.pos))) {
      this.pos += 1;
    }
  }

  private consumeNewline(): bool {
    if (this.pos >= this.len) return false;
    let c = byteAt(this.data, this.pos);
    if (c == 13u8) {
      this.pos += 1;
      if (this.pos < this.len && byteAt(this.data, this.pos) == 10u8) this.pos += 1;
      this.line += 1;
      return true;
    }
    if (c == 10u8) {
      this.pos += 1;
      this.line += 1;
      return true;
    }
    return false;
  }

  private skipWsAndComments(): void {
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 32u8 || c == 9u8) {
        this.pos += 1;
      } else if (c == 13u8 || c == 10u8) {
        this.consumeNewline();
      } else if (c == 35u8) {
        // '#' comment to end of line
        while (this.pos < this.len && byteAt(this.data, this.pos) != 10u8 && byteAt(this.data, this.pos) != 13u8) {
          this.pos += 1;
        }
      } else {
        break;
      }
    }
  }

  private expectLineEndOrComment(): void throws Error {
    this.skipInlineWs();
    if (this.pos >= this.len) return;
    let c = byteAt(this.data, this.pos);
    if (c == 35u8) {
      while (this.pos < this.len && byteAt(this.data, this.pos) != 10u8 && byteAt(this.data, this.pos) != 13u8) {
        this.pos += 1;
      }
      if (this.pos < this.len) this.consumeNewline();
      return;
    }
    if (c == 10u8 || c == 13u8) {
      this.consumeNewline();
      return;
    }
    throw tomlErr(this.line, "toml: unexpected trailing characters" as u8*);
  }

  private parseMultilineBasicString(): String throws Error {
    // caller positioned at opening '"""'
    this.pos += 3;
    if (this.pos < this.len && byteAt(this.data, this.pos) == 13u8) {
      this.pos += 1;
      if (this.pos < this.len && byteAt(this.data, this.pos) == 10u8) this.pos += 1;
      this.line += 1;
    } else if (this.pos < this.len && byteAt(this.data, this.pos) == 10u8) {
      this.pos += 1;
      this.line += 1;
    }
    let out = new StringBuffer(32);
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 34u8 && this.pos + 2 < this.len && byteAt(this.data, this.pos + 1) == 34u8 && byteAt(this.data, this.pos + 2) == 34u8) {
        this.pos += 3;
        return out.toString();
      }
      if (c == 13u8 || c == 10u8) {
        this.consumeNewline();
        out.appendByte(10);
      } else if (c == 92u8) {
        this.pos += 1;
        if (this.pos >= this.len) throw tomlErr(this.line, "toml: unterminated escape sequence" as u8*);
        let esc = byteAt(this.data, this.pos);
        if (esc == 13u8 || esc == 10u8) {
          this.consumeNewline();
          while (this.pos < this.len) {
            let wc = byteAt(this.data, this.pos);
            if (wc == 32u8 || wc == 9u8) this.pos += 1;
            else if (wc == 13u8 || wc == 10u8) this.consumeNewline();
            else break;
          }
        } else {
          this.pos += 1;
          if (esc == 34u8) out.appendByte(34);
          else if (esc == 92u8) out.appendByte(92);
          else if (esc == 98u8) out.appendByte(8);
          else if (esc == 102u8) out.appendByte(12);
          else if (esc == 110u8) out.appendByte(10);
          else if (esc == 114u8) out.appendByte(13);
          else if (esc == 116u8) out.appendByte(9);
          else throw tomlErr(this.line, "toml: invalid escape sequence" as u8*);
        }
      } else {
        out.appendByte(c as i32);
        this.pos += 1;
      }
    }
    throw tomlErr(this.line, "toml: unterminated multiline basic string" as u8*);
  }

  private parseMultilineLiteralString(): String throws Error {
    // caller positioned at opening "'''"
    this.pos += 3;
    if (this.pos < this.len && byteAt(this.data, this.pos) == 13u8) {
      this.pos += 1;
      if (this.pos < this.len && byteAt(this.data, this.pos) == 10u8) this.pos += 1;
      this.line += 1;
    } else if (this.pos < this.len && byteAt(this.data, this.pos) == 10u8) {
      this.pos += 1;
      this.line += 1;
    }
    let out = new StringBuffer(32);
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 39u8 && this.pos + 2 < this.len && byteAt(this.data, this.pos + 1) == 39u8 && byteAt(this.data, this.pos + 2) == 39u8) {
        this.pos += 3;
        return out.toString();
      }
      if (c == 13u8 || c == 10u8) {
        this.consumeNewline();
        out.appendByte(10);
      } else {
        out.appendByte(c as i32);
        this.pos += 1;
      }
    }
    throw tomlErr(this.line, "toml: unterminated multiline literal string" as u8*);
  }

  private parseBasicString(): String throws Error {
    // caller positioned at '"'
    if (this.pos + 2 < this.len && byteAt(this.data, this.pos + 1) == 34u8 && byteAt(this.data, this.pos + 2) == 34u8) {
      return this.parseMultilineBasicString();
    }
    this.pos += 1;
    let start = this.pos;
    let hasEscape = false;
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 34u8) {
        let s = String.new((this.data as usize) + (start as usize), this.pos - start);
        this.pos += 1;
        return s;
      }
      if (c == 10u8 || c == 13u8) {
        throw tomlErr(this.line, "toml: newline in basic string" as u8*);
      }
      if (c == 92u8) {
        hasEscape = true;
        break;
      }
      this.pos += 1;
    }
    if (!hasEscape) {
      throw tomlErr(this.line, "toml: unterminated basic string" as u8*);
    }
    let out = new StringBuffer((this.pos - start) + 16);
    if (this.pos > start) {
      out.append(String.new((this.data as usize) + (start as usize), this.pos - start));
    }
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 34u8) {
        this.pos += 1;
        return out.toString();
      }
      if (c == 10u8 || c == 13u8) {
        throw tomlErr(this.line, "toml: newline in basic string" as u8*);
      }
      if (c == 92u8) {
        this.pos += 1;
        if (this.pos >= this.len) throw tomlErr(this.line, "toml: unterminated escape sequence" as u8*);
        let esc = byteAt(this.data, this.pos);
        this.pos += 1;
        if (esc == 34u8) out.appendByte(34);
        else if (esc == 92u8) out.appendByte(92);
        else if (esc == 98u8) out.appendByte(8);
        else if (esc == 102u8) out.appendByte(12);
        else if (esc == 110u8) out.appendByte(10);
        else if (esc == 114u8) out.appendByte(13);
        else if (esc == 116u8) out.appendByte(9);
        else throw tomlErr(this.line, "toml: invalid escape sequence" as u8*);
      } else {
        out.appendByte(c as i32);
        this.pos += 1;
      }
    }
    throw tomlErr(this.line, "toml: unterminated basic string" as u8*);
  }

  private parseLiteralString(): String throws Error {
    // caller positioned at '\''
    if (this.pos + 2 < this.len && byteAt(this.data, this.pos + 1) == 39u8 && byteAt(this.data, this.pos + 2) == 39u8) {
      return this.parseMultilineLiteralString();
    }
    this.pos += 1;
    let start = this.pos;
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (c == 39u8) {
        let s = String.new((this.data as usize) + (start as usize), this.pos - start);
        this.pos += 1;
        return s;
      }
      if (c == 10u8 || c == 13u8) {
        throw tomlErr(this.line, "toml: newline in literal string" as u8*);
      }
      this.pos += 1;
    }
    throw tomlErr(this.line, "toml: unterminated literal string" as u8*);
  }

  private parseKey(): String throws Error {
    let c = this.peek();
    if (c == 34) return this.parseBasicString();
    if (c == 39) return this.parseLiteralString();
    let start = this.pos;
    while (this.pos < this.len && isBareKeyChar(byteAt(this.data, this.pos))) {
      this.pos += 1;
    }
    if (this.pos == start) {
      throw tomlErr(this.line, "toml: expected key" as u8*);
    }
    return String.new((this.data as usize) + (start as usize), this.pos - start);
  }

  private parseTableHeader(): String throws Error {
    // caller positioned at '['
    this.pos += 1;
    let isArrayTable = false;
    if (this.peek() == 91) {
      isArrayTable = true;
      this.pos += 1;
    }
    let rawStart = this.pos;
    let simple = true;
    let acc = String.new(0, 0);
    let dot = String.fromCString("." as usize);
    let first = true;
    while (true) {
      let wsBefore = this.pos;
      this.skipInlineWs();
      if (this.pos != wsBefore) simple = false;
      let segStart = this.pos;
      let c0 = this.peek();
      if (c0 == 34 || c0 == 39) simple = false;
      let seg = this.parseKey();
      let segEnd = this.pos;
      if (first) {
        acc = seg;
        first = false;
      } else {
        acc = acc.add(dot).add(seg);
      }
      let wsAfter = this.pos;
      this.skipInlineWs();
      if (this.pos != wsAfter) simple = false;
      let c = this.peek();
      if (c == 46) {
        this.pos += 1;
        continue;
      }
      if (c == 93) {
        this.pos += 1;
        if (isArrayTable) {
          if (this.peek() != 93) {
            throw tomlErr(this.line, "toml: expected ']]' to close array of tables" as u8*);
          }
          this.pos += 1;
        }
        this.expectLineEndOrComment();
        let name = String.new((this.data as usize) + (rawStart as usize), segEnd - rawStart) if (simple && segStart >= rawStart) else acc;
        if (isArrayTable) {
          return this.doc.registerArrayTable(name);
        }
        return name;
      }
      throw tomlErr(this.line, "toml: expected '.' or ']' in table header" as u8*);
    }
  }

  private parseNumber(): TomlValue throws Error {
    let clean = new ByteBuffer(32);
    let isFloat = false;
    let prevUnderscore = false;

    if (this.pos < this.len && (byteAt(this.data, this.pos) == 43u8 || byteAt(this.data, this.pos) == 45u8)) {
      clean.writeByte(byteAt(this.data, this.pos) as i32);
      this.pos += 1;
    }

    let intDigits = 0;
    while (this.pos < this.len) {
      let c = byteAt(this.data, this.pos);
      if (isDigitByte(c)) {
        clean.writeByte(c as i32);
        intDigits += 1;
        prevUnderscore = false;
        this.pos += 1;
      } else if (c == 95u8) {
        if (intDigits == 0 || prevUnderscore) {
          throw tomlErr(this.line, "toml: invalid underscore in number" as u8*);
        }
        prevUnderscore = true;
        this.pos += 1;
      } else {
        break;
      }
    }
    if (intDigits == 0 || prevUnderscore) {
      throw tomlErr(this.line, "toml: invalid number" as u8*);
    }

    if (this.pos < this.len && byteAt(this.data, this.pos) == 46u8) {
      isFloat = true;
      clean.writeByte(46);
      this.pos += 1;
      let fracDigits = 0;
      prevUnderscore = false;
      while (this.pos < this.len) {
        let c = byteAt(this.data, this.pos);
        if (isDigitByte(c)) {
          clean.writeByte(c as i32);
          fracDigits += 1;
          prevUnderscore = false;
          this.pos += 1;
        } else if (c == 95u8) {
          if (fracDigits == 0 || prevUnderscore) {
            throw tomlErr(this.line, "toml: invalid underscore in fractional part" as u8*);
          }
          prevUnderscore = true;
          this.pos += 1;
        } else {
          break;
        }
      }
      if (fracDigits == 0 || prevUnderscore) {
        throw tomlErr(this.line, "toml: expected digit after decimal point" as u8*);
      }
    }

    if (this.pos < this.len && (byteAt(this.data, this.pos) == 101u8 || byteAt(this.data, this.pos) == 69u8)) {
      isFloat = true;
      clean.writeByte(101);
      this.pos += 1;
      if (this.pos < this.len && (byteAt(this.data, this.pos) == 43u8 || byteAt(this.data, this.pos) == 45u8)) {
        clean.writeByte(byteAt(this.data, this.pos) as i32);
        this.pos += 1;
      }
      let expDigits = 0;
      prevUnderscore = false;
      while (this.pos < this.len) {
        let c = byteAt(this.data, this.pos);
        if (isDigitByte(c)) {
          clean.writeByte(c as i32);
          expDigits += 1;
          prevUnderscore = false;
          this.pos += 1;
        } else if (c == 95u8) {
          if (expDigits == 0 || prevUnderscore) {
            throw tomlErr(this.line, "toml: invalid underscore in exponent" as u8*);
          }
          prevUnderscore = true;
          this.pos += 1;
        } else {
          break;
        }
      }
      if (expDigits == 0 || prevUnderscore) {
        throw tomlErr(this.line, "toml: expected digit in exponent" as u8*);
      }
    }

    let numView = clean.toView();
    if (isFloat) {
      let fv = parseF64(numView) catch (e) {
        let _e = e;
        throw tomlErr(this.line, "toml: invalid float literal" as u8*);
      };
      return TomlValue.fromFloat(fv);
    }
    let iv = parseI64(numView) catch (e) {
      let _e = e;
      throw tomlErr(this.line, "toml: invalid integer literal" as u8*);
    };
    return TomlValue.fromInt(iv);
  }

  private matchKeyword(lit: u8*, litLen: isize): bool {
    if (this.pos + litLen > this.len) return false;
    for (let i: isize = 0; i < litLen; i += 1) {
      if (byteAt(this.data, this.pos + i) != byteAt(lit, i)) return false;
    }
    if (this.pos + litLen < this.len && isBareKeyChar(byteAt(this.data, this.pos + litLen))) {
      return false;
    }
    this.pos += litLen;
    return true;
  }

  private parseArray(): TomlValue throws Error {
    this.depth += 1;
    if (this.depth > MAX_TOML_DEPTH) {
      throw tomlErr(this.line, "toml: array nesting depth exceeded" as u8*);
    }
    this.pos += 1; // '['
    let items = newTomlArrayVec(4);
    this.skipWsAndComments();
    if (this.peek() == 93) {
      this.pos += 1;
      this.depth -= 1;
      return TomlValue.fromArray(items);
    }
    while (true) {
      this.skipWsAndComments();
      if (this.peek() == 93) {
        // allow trailing comma
        this.pos += 1;
        this.depth -= 1;
        return TomlValue.fromArray(items);
      }
      let elem = this.parseValue();
      items.push(elem);
      this.skipWsAndComments();
      let c = this.peek();
      if (c == 44) {
        this.pos += 1;
        continue;
      }
      if (c == 93) {
        this.pos += 1;
        this.depth -= 1;
        return TomlValue.fromArray(items);
      }
      throw tomlErr(this.line, "toml: expected ',' or ']' in array" as u8*);
    }
  }

  private looksLikeDateTime(): bool {
    // Check YYYY-MM-DD pattern (10 chars minimum) at this.pos.
    if (this.pos + 10 > this.len) return false;
    return isDigitByte(byteAt(this.data, this.pos)) &&
      isDigitByte(byteAt(this.data, this.pos + 1)) &&
      isDigitByte(byteAt(this.data, this.pos + 2)) &&
      isDigitByte(byteAt(this.data, this.pos + 3)) &&
      byteAt(this.data, this.pos + 4) == 45u8 &&
      isDigitByte(byteAt(this.data, this.pos + 5)) &&
      isDigitByte(byteAt(this.data, this.pos + 6)) &&
      byteAt(this.data, this.pos + 7) == 45u8 &&
      isDigitByte(byteAt(this.data, this.pos + 8)) &&
      isDigitByte(byteAt(this.data, this.pos + 9));
  }

  private parseDateTime(): String {
    let start = this.pos;
    this.pos += 10;
    if (this.pos < this.len) {
      let sep = byteAt(this.data, this.pos);
      if (sep == 84u8 || sep == 116u8 || sep == 32u8) {
        // Only consume space separator if followed by HH:MM.
        if (sep != 32u8 || (this.pos + 3 < this.len && isDigitByte(byteAt(this.data, this.pos + 1)) && byteAt(this.data, this.pos + 3) == 58u8)) {
          this.pos += 1;
          while (this.pos < this.len) {
            let ch = byteAt(this.data, this.pos);
            if (isDigitByte(ch) || ch == 58u8 || ch == 46u8 || ch == 43u8 || ch == 45u8 || ch == 90u8 || ch == 122u8) {
              this.pos += 1;
            } else {
              break;
            }
          }
        }
      }
    }
    return String.new((this.data as usize) + (start as usize), this.pos - start);
  }

  private parseInlineTable(tableName: String): void throws Error {
    // caller positioned at '{'
    this.depth += 1;
    if (this.depth > MAX_TOML_DEPTH) {
      throw tomlErr(this.line, "toml: inline table nesting depth exceeded" as u8*);
    }
    this.pos += 1;
    this.skipInlineWs();
    if (this.peek() == 125) {
      this.pos += 1;
      this.depth -= 1;
      return;
    }
    let dot = String.fromCString("." as usize);
    while (true) {
      this.skipInlineWs();
      let subTable = tableName;
      let leafKey = this.parseKey();
      this.skipInlineWs();
      while (this.peek() == 46) {
        this.pos += 1;
        this.skipInlineWs();
        subTable = leafKey if subTable.isEmpty() else subTable.add(dot).add(leafKey);
        leafKey = this.parseKey();
        this.skipInlineWs();
      }
      if (this.peek() != 61) {
        throw tomlErr(this.line, "toml: expected '=' in inline table" as u8*);
      }
      this.pos += 1;
      this.skipInlineWs();
      this.parseEntryValue(subTable, leafKey);
      this.skipInlineWs();
      let c = this.peek();
      if (c == 44) {
        this.pos += 1;
        continue;
      }
      if (c == 125) {
        this.pos += 1;
        this.depth -= 1;
        return;
      }
      throw tomlErr(this.line, "toml: expected ',' or '}' in inline table" as u8*);
    }
  }

  private parseValue(): TomlValue throws Error {
    let c = this.peek();
    if (c < 0) throw tomlErr(this.line, "toml: expected value" as u8*);
    if (c == 34) return TomlValue.fromStr(this.parseBasicString());
    if (c == 39) return TomlValue.fromStr(this.parseLiteralString());
    if (c == 91) return this.parseArray();
    if (c == 116) {
      if (this.matchKeyword("true" as u8*, 4)) return TomlValue.fromBool(true);
      throw tomlErr(this.line, "toml: invalid boolean literal" as u8*);
    }
    if (c == 102) {
      if (this.matchKeyword("false" as u8*, 5)) return TomlValue.fromBool(false);
      throw tomlErr(this.line, "toml: invalid boolean literal" as u8*);
    }
    if (c >= 48 && c <= 57 && this.looksLikeDateTime()) {
      return TomlValue.fromDateTime(this.parseDateTime());
    }
    if (c == 43 || c == 45 || (c >= 48 && c <= 57)) {
      return this.parseNumber();
    }
    throw tomlErr(this.line, "toml: unexpected value token" as u8*);
  }

  private parseEntryValue(table: String, key: String): void throws Error {
    let c = this.peek();
    if (c < 0) throw tomlErr(this.line, "toml: expected value" as u8*);
    if (c == 34) {
      this.doc.setStr(table, key, this.parseBasicString());
      return;
    }
    if (c == 39) {
      this.doc.setStr(table, key, this.parseLiteralString());
      return;
    }
    if (c == 91) {
      let arr = this.parseArray();
      this.doc.setArray(table, key, arr.arrVal);
      return;
    }
    if (c == 123) {
      let dot = String.fromCString("." as usize);
      let nested = key if table.isEmpty() else table.add(dot).add(key);
      this.parseInlineTable(nested);
      return;
    }
    if (c == 116) {
      if (this.matchKeyword("true" as u8*, 4)) {
        this.doc.setBool(table, key, true);
        return;
      }
      throw tomlErr(this.line, "toml: invalid boolean literal" as u8*);
    }
    if (c == 102) {
      if (this.matchKeyword("false" as u8*, 5)) {
        this.doc.setBool(table, key, false);
        return;
      }
      throw tomlErr(this.line, "toml: invalid boolean literal" as u8*);
    }
    if (c >= 48 && c <= 57 && this.looksLikeDateTime()) {
      this.doc.setDateTime(table, key, this.parseDateTime());
      return;
    }
    if (c == 43 || c == 45 || (c >= 48 && c <= 57)) {
      let num = this.parseNumber();
      if (num.kind == TomlKind.Float) this.doc.setFloat(table, key, num.floatVal);
      else this.doc.setInt(table, key, num.intVal);
      return;
    }
    throw tomlErr(this.line, "toml: unexpected value token" as u8*);
  }

  parse(): TomlDocument throws Error {
    let currentTable = String.new(0, 0);
    let dot = String.fromCString("." as usize);
    while (true) {
      this.skipWsAndComments();
      if (this.pos >= this.len) break;
      let c = this.peek();
      if (c == 91) {
        currentTable = this.parseTableHeader();
        continue;
      }
      let targetTable = currentTable;
      let key = this.parseKey();
      this.skipInlineWs();
      while (this.peek() == 46) {
        this.pos += 1;
        this.skipInlineWs();
        targetTable = key if targetTable.isEmpty() else targetTable.add(dot).add(key);
        key = this.parseKey();
        this.skipInlineWs();
      }
      if (this.peek() != 61) {
        throw tomlErr(this.line, "toml: expected '=' after key" as u8*);
      }
      this.pos += 1;
      this.skipInlineWs();
      if (this.doc.has(targetTable, key)) {
        throw tomlErr(this.line, "toml: duplicate key in table" as u8*);
      }
      this.parseEntryValue(targetTable, key);
      this.expectLineEndOrComment();
    }
    return this.doc;
  }
}

export function parseToml(text: String): TomlDocument throws Error {
  let parser = new TomlParser(text);
  return parser.parse();
}
