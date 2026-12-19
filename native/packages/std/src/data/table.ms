// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC columnar `Table` (`DataFrame`) with contiguous typed buffers, SIMD aggregations,
// CSV loading, and relational operators (`@modelscript/std/data/table`).
import { Heap } from "@modelscript/std/mem/heap";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { panic } from "@modelscript/std/core/panic";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { hashInteger } from "@modelscript/std/core/hash";
import { sqrt } from "@modelscript/std/core/math";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { StringView } from "@modelscript/std/text/string-view";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseF64, parseI64 } from "@modelscript/std/text/parse";
import { CsvReader, CsvWriter } from "@modelscript/std/data/csv";

export enum ColumnKind {
  Int64 = 0,
  Float64 = 1,
  Str = 2,
  Bool = 3,
}

export struct ColSummary {
  count: isize;
  sum: f64;
  mean: f64;
  min: f64;
  max: f64;
  stddev: f64;
}

function makeInvalidInput(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, StringView.fromCString(msg as usize));
}

function isBoolTrue(s: StringView): bool {
  if (s.len == 1 && s.data[0] == 49u8) return true;
  if (s.len == 4) {
    let c0 = s.data[0];
    let c1 = s.data[1];
    let c2 = s.data[2];
    let c3 = s.data[3];
    if (c0 == 116u8 && c1 == 114u8 && c2 == 117u8 && c3 == 101u8) return true;
    if (c0 == 84u8 && c1 == 82u8 && c2 == 85u8 && c3 == 69u8) return true;
  }
  return false;
}

function isBoolFalse(s: StringView): bool {
  if (s.len == 1 && s.data[0] == 48u8) return true;
  if (s.len == 5) {
    let c0 = s.data[0];
    let c1 = s.data[1];
    let c2 = s.data[2];
    let c3 = s.data[3];
    let c4 = s.data[4];
    if (c0 == 102u8 && c1 == 97u8 && c2 == 108u8 && c3 == 115u8 && c4 == 101u8) return true;
    if (c0 == 70u8 && c1 == 65u8 && c2 == 76u8 && c3 == 83u8 && c4 == 69u8) return true;
  }
  return false;
}

function compareKeyF64(a: f64, b: f64, ascending: bool): i32 {
  if (a < b) return -1 if ascending else 1;
  if (a > b) return 1 if ascending else -1;
  return 0;
}

function insertionSortIdxF64(keys: f64*, order: isize*, lo: isize, hi: isize, ascending: bool): void {
  let i = lo + 1;
  while (i <= hi) {
    let idx = order[i];
    let key = keys[idx];
    let j = i - 1;
    while (j >= lo && compareKeyF64(keys[order[j]], key, ascending) > 0) {
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = idx;
    i += 1;
  }
}

function siftDownIdxF64(keys: f64*, order: isize*, lo: isize, start: isize, end: isize, ascending: bool): void {
  let root = start;
  while (true) {
    let child = root * 2 + 1;
    if (child > end) break;
    let swapIdx = root;
    if (compareKeyF64(keys[order[lo + swapIdx]], keys[order[lo + child]], ascending) < 0) {
      swapIdx = child;
    }
    if (child + 1 <= end && compareKeyF64(keys[order[lo + swapIdx]], keys[order[lo + child + 1]], ascending) < 0) {
      swapIdx = child + 1;
    }
    if (swapIdx == root) break;
    let tmp = order[lo + root];
    order[lo + root] = order[lo + swapIdx];
    order[lo + swapIdx] = tmp;
    root = swapIdx;
  }
}

function heapSortIdxF64(keys: f64*, order: isize*, lo: isize, hi: isize, ascending: bool): void {
  let count = hi - lo + 1;
  if (count <= 1) return;
  let start = (count - 2) >> 1;
  while (start >= 0) {
    siftDownIdxF64(keys, order, lo, start, count - 1, ascending);
    start -= 1;
  }
  let end = count - 1;
  while (end > 0) {
    let tmp = order[lo + end];
    order[lo + end] = order[lo];
    order[lo] = tmp;
    end -= 1;
    siftDownIdxF64(keys, order, lo, 0, end, ascending);
  }
}

function quickSortIdxF64(keys: f64*, order: isize*, loIn: isize, hiIn: isize, depthIn: i32, ascending: bool): void {
  let lo = loIn;
  let hi = hiIn;
  let depth = depthIn;
  while (hi - lo > 16) {
    if (depth <= 0) {
      heapSortIdxF64(keys, order, lo, hi, ascending);
      return;
    }
    depth -= 1;
    let mid = lo + ((hi - lo) >> 1);
    let pivot = keys[order[mid]];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (i <= hi && compareKeyF64(keys[order[i]], pivot, ascending) < 0) i += 1;
      while (j >= lo && compareKeyF64(keys[order[j]], pivot, ascending) > 0) j -= 1;
      if (i <= j) {
        let tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (j - lo < hi - i) {
      if (lo < j) quickSortIdxF64(keys, order, lo, j, depth, ascending);
      lo = i;
    } else {
      if (i < hi) quickSortIdxF64(keys, order, i, hi, depth, ascending);
      hi = j;
    }
  }
  if (lo < hi) insertionSortIdxF64(keys, order, lo, hi, ascending);
}

function compareKeyI64(a: i64, b: i64, ascending: bool): i32 {
  if (a < b) return -1 if ascending else 1;
  if (a > b) return 1 if ascending else -1;
  return 0;
}

function insertionSortIdxI64(keys: i64*, order: isize*, lo: isize, hi: isize, ascending: bool): void {
  let i = lo + 1;
  while (i <= hi) {
    let idx = order[i];
    let key = keys[idx];
    let j = i - 1;
    while (j >= lo && compareKeyI64(keys[order[j]], key, ascending) > 0) {
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = idx;
    i += 1;
  }
}

function siftDownIdxI64(keys: i64*, order: isize*, lo: isize, start: isize, end: isize, ascending: bool): void {
  let root = start;
  while (true) {
    let child = root * 2 + 1;
    if (child > end) break;
    let swapIdx = root;
    if (compareKeyI64(keys[order[lo + swapIdx]], keys[order[lo + child]], ascending) < 0) {
      swapIdx = child;
    }
    if (child + 1 <= end && compareKeyI64(keys[order[lo + swapIdx]], keys[order[lo + child + 1]], ascending) < 0) {
      swapIdx = child + 1;
    }
    if (swapIdx == root) break;
    let tmp = order[lo + root];
    order[lo + root] = order[lo + swapIdx];
    order[lo + swapIdx] = tmp;
    root = swapIdx;
  }
}

function heapSortIdxI64(keys: i64*, order: isize*, lo: isize, hi: isize, ascending: bool): void {
  let count = hi - lo + 1;
  if (count <= 1) return;
  let start = (count - 2) >> 1;
  while (start >= 0) {
    siftDownIdxI64(keys, order, lo, start, count - 1, ascending);
    start -= 1;
  }
  let end = count - 1;
  while (end > 0) {
    let tmp = order[lo + end];
    order[lo + end] = order[lo];
    order[lo] = tmp;
    end -= 1;
    siftDownIdxI64(keys, order, lo, 0, end, ascending);
  }
}

function quickSortIdxI64(keys: i64*, order: isize*, loIn: isize, hiIn: isize, depthIn: i32, ascending: bool): void {
  let lo = loIn;
  let hi = hiIn;
  let depth = depthIn;
  while (hi - lo > 16) {
    if (depth <= 0) {
      heapSortIdxI64(keys, order, lo, hi, ascending);
      return;
    }
    depth -= 1;
    let mid = lo + ((hi - lo) >> 1);
    let pivot = keys[order[mid]];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (i <= hi && compareKeyI64(keys[order[i]], pivot, ascending) < 0) i += 1;
      while (j >= lo && compareKeyI64(keys[order[j]], pivot, ascending) > 0) j -= 1;
      if (i <= j) {
        let tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
        i += 1;
        j -= 1;
      }
    }
    if (j - lo < hi - i) {
      if (lo < j) quickSortIdxI64(keys, order, lo, j, depth, ascending);
      lo = i;
    } else {
      if (i < hi) quickSortIdxI64(keys, order, i, hi, depth, ascending);
      hi = j;
    }
  }
  if (lo < hi) insertionSortIdxI64(keys, order, lo, hi, ascending);
}

function formatF64Compact(buf: StringBuffer, value: f64): void {
  if (value != value) {
    buf.appendCString("nan" as u8*);
    return;
  }
  if (value == 0.0) {
    buf.appendByte(48);
    return;
  }
  if (value >= -9007199254740992.0 && value <= 9007199254740992.0) {
    let asInt = value as i64;
    if ((asInt as f64) == value) {
      buf.appendI64(asInt);
      return;
    }
  }
  let startLen = buf.len();
  buf.appendF64(value, 12);
  let end = buf.buffer.len;
  let hasDot = false;
  let hasExp = false;
  for (let i: isize = startLen; i < end; i += 1) {
    let ch = buf.buffer.data[i];
    if (ch == 46u8) {
      hasDot = true;
    } else if (ch == 101u8 || ch == 69u8) {
      hasExp = true;
    }
  }
  if (hasDot && !hasExp) {
    while (buf.buffer.len > startLen && buf.buffer.data[buf.buffer.len - 1] == 48u8) {
      buf.buffer.len -= 1;
    }
    if (buf.buffer.len > startLen && buf.buffer.data[buf.buffer.len - 1] == 46u8) {
      buf.buffer.len -= 1;
    }
    buf.terminate();
  }
}

function writeJsonHexByte(buf: StringBuffer, b: i32): void {
  let digits = "0123456789abcdef" as u8*;
  buf.appendByte(digits[(b >> 4) & 15] as i32);
  buf.appendByte(digits[b & 15] as i32);
}

function writeJsonString(buf: StringBuffer, s: StringView): void {
  buf.appendByte(34);
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = s.data[i] as i32;
    if (c == 34) buf.appendCString("\\\"" as u8*);
    else if (c == 92) buf.appendCString("\\\\" as u8*);
    else if (c == 8) buf.appendCString("\\b" as u8*);
    else if (c == 12) buf.appendCString("\\f" as u8*);
    else if (c == 10) buf.appendCString("\\n" as u8*);
    else if (c == 13) buf.appendCString("\\r" as u8*);
    else if (c == 9) buf.appendCString("\\t" as u8*);
    else if (c < 32) {
      buf.appendCString("\\u00" as u8*);
      writeJsonHexByte(buf, c);
    } else {
      buf.appendByte(c);
    }
  }
  buf.appendByte(34);
}

function writeJsonNumber(buf: StringBuffer, value: f64): void {
  // NaN and +/-Infinity serialize to `null` per RFC 8259.
  if (value != value) {
    buf.appendCString("null" as u8*);
    return;
  }
  let inf = 1.0 / 0.0;
  if (value == inf || value == -inf) {
    buf.appendCString("null" as u8*);
    return;
  }
  formatF64Compact(buf, value);
}

function maxSortDepth(len: isize): i32 {
  let d = 0;
  let n = len;
  while (n > 1) {
    n = n >> 1;
    d += 1;
  }
  return d * 2;
}

function fnv1a32(data: u8*, len: isize): u32 {
  let h: u32 = 2166136261 as u32;
  let prime: u32 = 16777619 as u32;
  for (let i: isize = 0; i < len; i += 1) {
    h = (h ^ (data[i] as u32)) * prime;
  }
  return h;
}

function mixPairHash(h1: u64, h2: u64): u64 {
  return h1 ^ (h2 + (0x9e3779b97f4a7c15 as u64) + (h1 << (6 as u64)) + (h1 >> (2 as u64)));
}

function writeI64LE(buf: ByteBuffer, v: i64): void {
  let u = v as u64;
  buf.writeU32((u & (0xffffffff as u64)) as i32);
  buf.writeU32(((u >> (32 as u64)) & (0xffffffff as u64)) as i32);
}

function readU32LE(data: u8*, pos: isize): u32 {
  let b0 = data[pos] as u32;
  let b1 = (data[pos + 1] as u32) << (8 as u32);
  let b2 = (data[pos + 2] as u32) << (16 as u32);
  let b3 = (data[pos + 3] as u32) << (24 as u32);
  return b0 | b1 | b2 | b3;
}

function readI64LE(data: u8*, pos: isize): i64 {
  let lo = readU32LE(data, pos) as u64;
  let hi = readU32LE(data, pos + 4) as u64;
  return (lo | (hi << (32 as u64))) as i64;
}

function writeF64LE(buf: ByteBuffer, v: f64, scratch: u8*): void {
  store<f64>(scratch as usize, v);
  buf.writeBytes(scratch, 8);
}

function readF64LE(data: u8*, pos: isize, scratch: u8*): f64 {
  copyBytes(scratch as usize, (data as usize) + (pos as usize), 8);
  return load<f64>(scratch as usize);
}

function copyStrToArena(data: u8*, pos: isize, strLen: isize): StringView {
  if (strLen <= 0) return StringView.new(0, 0);
  let dst = alloc(strLen as usize);
  copyBytes(dst, (data as usize) + (pos as usize), strLen as usize);
  return StringView.new(dst, strLen);
}

function initTableHeap(t: Table): Table {
  t.names = Vector<StringView>.withHeap(8);
  t.kinds = Vector<ColumnKind>.withHeap(8);
  t.slotIndices = Vector<isize>.withHeap(8);
  t.nullCols = Vector<usize>.withHeap(8);
  t.i64Cols = Vector<Vector<i64>>.withHeap(4);
  t.f64Cols = Vector<Vector<f64>>.withHeap(4);
  t.strCols = Vector<Vector<StringView>>.withHeap(4);
  t.boolCols = Vector<Vector<u8>>.withHeap(4);
  t.backingHeap = true;
  t.destroyed = false;
  return t;
}

// Columnar table (DataFrame) backed by contiguous typed vectors.
// Arena-backed by default (`new Table()` / `Table.create()`); use `Table.withHeap()`
// for deterministic TLSF heap backing reclaimed by the idempotent `destructor()`.
export class Table {
  names: Vector<StringView>;
  kinds: Vector<ColumnKind>;
  slotIndices: Vector<isize>;
  nullCols: Vector<usize>;
  i64Cols: Vector<Vector<i64>>;
  f64Cols: Vector<Vector<f64>>;
  strCols: Vector<Vector<StringView>>;
  boolCols: Vector<Vector<u8>>;
  backingHeap: bool;
  destroyed: bool;

  constructor() {
    this.names = new Vector<StringView>(8);
    this.kinds = new Vector<ColumnKind>(8);
    this.slotIndices = new Vector<isize>(8);
    this.nullCols = new Vector<usize>(8);
    this.i64Cols = new Vector<Vector<i64>>(4);
    this.f64Cols = new Vector<Vector<f64>>(4);
    this.strCols = new Vector<Vector<StringView>>(4);
    this.boolCols = new Vector<Vector<u8>>(4);
    this.backingHeap = false;
    this.destroyed = false;
  }

  static create(): Table {
    return new Table();
  }

  // Construct a table whose header, column lists, and all column backing buffers live on the TLSF Heap.
  // Calling `destructor()` releases every backing buffer and is idempotent.
  static withHeap(): Table {
    return initTableHeap(Heap.allocate(sizeof(Table)) as Table);
  }

  @closes
  free(): void {
    if (!this.backingHeap || this.destroyed) return;
    if ((this.i64Cols as usize) != 0) {
      let cols = this.i64Cols;
      let colsPtr = cols as usize;
      for (let i: isize = 0; i < cols.len; i += 1) {
        let col = cols.getUnchecked(i);
        let colPtr = col as usize;
        if (colPtr != 0) {
          col.free();
          Heap.deallocate(colPtr);
        }
      }
      cols.free();
      Heap.deallocate(colsPtr);
    }
    if ((this.f64Cols as usize) != 0) {
      let cols = this.f64Cols;
      let colsPtr = cols as usize;
      for (let i: isize = 0; i < cols.len; i += 1) {
        let col = cols.getUnchecked(i);
        let colPtr = col as usize;
        if (colPtr != 0) {
          col.free();
          Heap.deallocate(colPtr);
        }
      }
      cols.free();
      Heap.deallocate(colsPtr);
    }
    if ((this.strCols as usize) != 0) {
      let cols = this.strCols;
      let colsPtr = cols as usize;
      for (let i: isize = 0; i < cols.len; i += 1) {
        let col = cols.getUnchecked(i);
        let colPtr = col as usize;
        if (colPtr != 0) {
          col.free();
          Heap.deallocate(colPtr);
        }
      }
      cols.free();
      Heap.deallocate(colsPtr);
    }
    if ((this.boolCols as usize) != 0) {
      let cols = this.boolCols;
      let colsPtr = cols as usize;
      for (let i: isize = 0; i < cols.len; i += 1) {
        let col = cols.getUnchecked(i);
        let colPtr = col as usize;
        if (colPtr != 0) {
          col.free();
          Heap.deallocate(colPtr);
        }
      }
      cols.free();
      Heap.deallocate(colsPtr);
    }
    if ((this.names as usize) != 0) {
      let namesPtr = this.names as usize;
      this.names.free();
      Heap.deallocate(namesPtr);
    }
    if ((this.kinds as usize) != 0) {
      let kindsPtr = this.kinds as usize;
      this.kinds.free();
      Heap.deallocate(kindsPtr);
    }
    if ((this.nullCols as usize) != 0) {
      let cols = this.nullCols;
      let colsPtr = cols as usize;
      for (let i: isize = 0; i < cols.len; i += 1) {
        let raw = cols.getUnchecked(i);
        if (raw != 0) {
          let col = raw as Vector<u8>;
          col.free();
          Heap.deallocate(raw);
        }
      }
      cols.free();
      Heap.deallocate(colsPtr);
    }
    if ((this.slotIndices as usize) != 0) {
      let idxPtr = this.slotIndices as usize;
      this.slotIndices.free();
      Heap.deallocate(idxPtr);
    }
    this.backingHeap = false;
    this.destroyed = true;
  }

  private getI64Col(slot: isize): Vector<i64> {
    return this.i64Cols.getUnchecked(slot);
  }

  private getF64Col(slot: isize): Vector<f64> {
    return this.f64Cols.getUnchecked(slot);
  }

  private getStrCol(slot: isize): Vector<StringView> {
    return this.strCols.getUnchecked(slot);
  }

  private getBoolCol(slot: isize): Vector<u8> {
    return this.boolCols.getUnchecked(slot);
  }

  private checkCol(col: isize): void {
    if (col < 0 || col >= this.names.len) {
      panic("Table: column index out of bounds" as u8*);
    }
  }

  private expectKind(col: isize, expected: ColumnKind): isize {
    this.checkCol(col);
    if (this.kinds.getUnchecked(col) != expected) {
      panic("Table: column kind mismatch" as u8*);
    }
    return this.slotIndices.getUnchecked(col);
  }

  private addColumnOfKind(name: StringView, kind: ColumnKind): isize {
    if (kind == ColumnKind.Int64) return this.addI64Column(name);
    if (kind == ColumnKind.Float64) return this.addF64Column(name);
    if (kind == ColumnKind.Str) return this.addStrColumn(name);
    return this.addBoolColumn(name);
  }

  private createNullVec(cap: isize): Vector<u8> {
    let c = cap if cap > 8 else 8;
    if (this.backingHeap) {
      return Vector<u8>.withHeap(c);
    }
    return new Vector<u8>(c);
  }

  private colLenUnchecked(col: isize): isize {
    let k = this.kinds.getUnchecked(col);
    let slot = this.slotIndices.getUnchecked(col);
    if (k == ColumnKind.Int64) return this.getI64Col(slot).len;
    if (k == ColumnKind.Float64) return this.getF64Col(slot).len;
    if (k == ColumnKind.Str) return this.getStrCol(slot).len;
    return this.getBoolCol(slot).len;
  }

  private onPushNonNull(col: isize): void {
    let raw = this.nullCols.getUnchecked(col);
    if (raw != 0) {
      (raw as Vector<u8>).push(0u8);
    }
  }

  private markLastNull(col: isize): void {
    let raw = this.nullCols.getUnchecked(col);
    if (raw != 0) {
      (raw as Vector<u8>).push(1u8);
      return;
    }
    let len = this.colLenUnchecked(col);
    let nv = this.createNullVec(len);
    for (let i: isize = 0; i < len - 1; i += 1) {
      nv.push(0u8);
    }
    nv.push(1u8);
    this.nullCols.setUnchecked(col, nv as usize);
  }

  private isNullUnchecked(col: isize, row: isize): bool {
    let raw = this.nullCols.getUnchecked(col);
    if (raw == 0) return false;
    return (raw as Vector<u8>).getUnchecked(row) != 0u8;
  }

  addI64Column(name: StringView): isize {
    let colIdx = this.names.len;
    let slot = this.i64Cols.len;
    let buf: Vector<i64>;
    if (this.backingHeap) {
      buf = Vector<i64>.withHeap(8);
    } else {
      buf = new Vector<i64>(8);
    }
    this.i64Cols.push(buf);
    this.names.push(name);
    this.kinds.push(ColumnKind.Int64);
    this.slotIndices.push(slot);
    this.nullCols.push(0);
    return colIdx;
  }

  addF64Column(name: StringView): isize {
    let colIdx = this.names.len;
    let slot = this.f64Cols.len;
    let buf: Vector<f64>;
    if (this.backingHeap) {
      buf = Vector<f64>.withHeap(8);
    } else {
      buf = new Vector<f64>(8);
    }
    this.f64Cols.push(buf);
    this.names.push(name);
    this.kinds.push(ColumnKind.Float64);
    this.slotIndices.push(slot);
    this.nullCols.push(0);
    return colIdx;
  }

  addStrColumn(name: StringView): isize {
    let colIdx = this.names.len;
    let slot = this.strCols.len;
    let buf: Vector<StringView>;
    if (this.backingHeap) {
      buf = Vector<StringView>.withHeap(8);
    } else {
      buf = new Vector<StringView>(8);
    }
    this.strCols.push(buf);
    this.names.push(name);
    this.kinds.push(ColumnKind.Str);
    this.slotIndices.push(slot);
    this.nullCols.push(0);
    return colIdx;
  }

  addBoolColumn(name: StringView): isize {
    let colIdx = this.names.len;
    let slot = this.boolCols.len;
    let buf: Vector<u8>;
    if (this.backingHeap) {
      buf = Vector<u8>.withHeap(8);
    } else {
      buf = new Vector<u8>(8);
    }
    this.boolCols.push(buf);
    this.names.push(name);
    this.kinds.push(ColumnKind.Bool);
    this.slotIndices.push(slot);
    this.nullCols.push(0);
    return colIdx;
  }

  colCount(): isize {
    if (this.destroyed || (this.names as usize) == 0) return 0;
    return this.names.len;
  }

  rowCount(): isize {
    ensure result >= 0;
    if (this.colCount() == 0) return 0;
    let k = this.kinds.getUnchecked(0);
    let slot = this.slotIndices.getUnchecked(0);
    if (k == ColumnKind.Int64) return this.getI64Col(slot).len;
    if (k == ColumnKind.Float64) return this.getF64Col(slot).len;
    if (k == ColumnKind.Str) return this.getStrCol(slot).len;
    return this.getBoolCol(slot).len;
  }

  columnIndex(name: StringView): isize {
    for (let i: isize = 0; i < this.names.len; i += 1) {
      if (this.names.getUnchecked(i).equals(name)) return i;
    }
    return -1;
  }

  columnName(col: isize): StringView {
    this.checkCol(col);
    return this.names.getUnchecked(col);
  }

  columnKind(col: isize): ColumnKind {
    this.checkCol(col);
    return this.kinds.getUnchecked(col);
  }

  columnKinds(): ColumnKind[] {
    return this.kinds.asSlice();
  }

  pushI64(col: isize, v: i64): void {
    let slot = this.expectKind(col, ColumnKind.Int64);
    this.getI64Col(slot).push(v);
    this.onPushNonNull(col);
  }

  pushF64(col: isize, v: f64): void {
    let slot = this.expectKind(col, ColumnKind.Float64);
    this.getF64Col(slot).push(v);
    this.onPushNonNull(col);
  }

  pushStr(col: isize, v: StringView): void {
    let slot = this.expectKind(col, ColumnKind.Str);
    this.getStrCol(slot).push(v);
    this.onPushNonNull(col);
  }

  pushBool(col: isize, v: bool): void {
    let slot = this.expectKind(col, ColumnKind.Bool);
    this.getBoolCol(slot).push(1u8 if v else 0u8);
    this.onPushNonNull(col);
  }

  pushNull(col: isize): void {
    this.checkCol(col);
    this.pushDefaultCell(this, col);
    this.markLastNull(col);
  }

  isNull(col: isize, row: isize): bool {
    this.checkCol(col);
    let len = this.colLenUnchecked(col);
    if (row < 0 || row >= len) {
      panic("Table.isNull: row index out of bounds" as u8*);
    }
    return this.isNullUnchecked(col, row);
  }

  setNull(col: isize, row: isize, flag: bool): void {
    this.checkCol(col);
    let len = this.colLenUnchecked(col);
    if (row < 0 || row >= len) {
      panic("Table.setNull: row index out of bounds" as u8*);
    }
    let raw = this.nullCols.getUnchecked(col);
    if (raw == 0) {
      if (!flag) return;
      let nv = this.createNullVec(len);
      for (let i: isize = 0; i < len; i += 1) {
        nv.push(0u8);
      }
      nv.setUnchecked(row, 1u8);
      this.nullCols.setUnchecked(col, nv as usize);
      return;
    }
    (raw as Vector<u8>).setUnchecked(row, 1u8 if flag else 0u8);
  }

  getI64(col: isize, row: isize): i64 {
    let slot = this.expectKind(col, ColumnKind.Int64);
    return this.getI64Col(slot).get(row);
  }

  getF64(col: isize, row: isize): f64 {
    let slot = this.expectKind(col, ColumnKind.Float64);
    return this.getF64Col(slot).get(row);
  }

  getStr(col: isize, row: isize): StringView {
    let slot = this.expectKind(col, ColumnKind.Str);
    return this.getStrCol(slot).get(row);
  }

  getBool(col: isize, row: isize): bool {
    let slot = this.expectKind(col, ColumnKind.Bool);
    return this.getBoolCol(slot).get(row) != 0u8;
  }

  private copyCell(srcCol: isize, srcRow: isize, dst: Table, dstCol: isize): void {
    if (this.isNullUnchecked(srcCol, srcRow)) {
      dst.pushNull(dstCol);
      return;
    }
    let k = this.kinds.getUnchecked(srcCol);
    let srcSlot = this.slotIndices.getUnchecked(srcCol);
    let dstSlot = dst.slotIndices.getUnchecked(dstCol);
    if (k == ColumnKind.Int64) {
      dst.getI64Col(dstSlot).push(this.getI64Col(srcSlot).getUnchecked(srcRow));
    } else if (k == ColumnKind.Float64) {
      dst.getF64Col(dstSlot).push(this.getF64Col(srcSlot).getUnchecked(srcRow));
    } else if (k == ColumnKind.Str) {
      dst.getStrCol(dstSlot).push(this.getStrCol(srcSlot).getUnchecked(srcRow));
    } else {
      dst.getBoolCol(dstSlot).push(this.getBoolCol(srcSlot).getUnchecked(srcRow));
    }
    dst.onPushNonNull(dstCol);
  }

  private pushDefaultCell(dst: Table, dstCol: isize): void {
    let k = dst.kinds.getUnchecked(dstCol);
    let dstSlot = dst.slotIndices.getUnchecked(dstCol);
    if (k == ColumnKind.Int64) {
      dst.getI64Col(dstSlot).push(0 as i64);
    } else if (k == ColumnKind.Float64) {
      dst.getF64Col(dstSlot).push(0.0);
    } else if (k == ColumnKind.Str) {
      dst.getStrCol(dstSlot).push(StringView.new(0, 0));
    } else {
      dst.getBoolCol(dstSlot).push(0u8);
    }
  }

  private cloneSchema(): Table {
    let out = Table.create();
    let cols = this.names.len;
    for (let c: isize = 0; c < cols; c += 1) {
      out.addColumnOfKind(this.names.getUnchecked(c), this.columnKind(c));
    }
    return out;
  }

  static fromCsv(input: StringView, kinds: ColumnKind[], hasHeader: bool): Table throws Error {
    let table = Table.create();
    let numCols = kinds.len;
    let reader = new CsvReader(input, 0u8);
    let row = new Vector<StringView>(numCols if numCols > 8 else 8);

    if (hasHeader) {
      if (!reader.readRow(row)) {
        for (let c: isize = 0; c < numCols; c += 1) {
          let nb = new StringBuffer(16);
          nb.appendCString("col" as u8*);
          nb.appendI64(c as i64);
          table.addColumnOfKind(nb.toString(), kinds.data[c]);
        }
        return table;
      }
      if (row.len != numCols) {
        throw makeInvalidInput("Table.fromCsv: header column count does not match kinds" as u8*);
      }
      for (let c: isize = 0; c < numCols; c += 1) {
        table.addColumnOfKind(row.getUnchecked(c), kinds.data[c]);
      }
    } else {
      for (let c: isize = 0; c < numCols; c += 1) {
        let nb = new StringBuffer(16);
        nb.appendCString("col" as u8*);
        nb.appendI64(c as i64);
        table.addColumnOfKind(nb.toString(), kinds.data[c]);
      }
    }

    while (reader.readRow(row)) {
      if (row.len != numCols) {
        throw makeInvalidInput("Table.fromCsv: row column count does not match schema" as u8*);
      }
      for (let c: isize = 0; c < numCols; c += 1) {
        let cell = row.getUnchecked(c);
        let k = kinds.data[c];
        if (k == ColumnKind.Int64) {
          let v = parseI64(cell.trim()) catch (e) {
            throw e;
          };
          table.pushI64(c, v);
        } else if (k == ColumnKind.Float64) {
          let v = parseF64(cell.trim()) catch (e) {
            throw e;
          };
          table.pushF64(c, v);
        } else if (k == ColumnKind.Str) {
          table.pushStr(c, cell);
        } else {
          let trimmed = cell.trim();
          if (isBoolTrue(trimmed)) {
            table.pushBool(c, true);
          } else if (isBoolFalse(trimmed)) {
            table.pushBool(c, false);
          } else {
            throw makeInvalidInput("Table.fromCsv: invalid boolean field" as u8*);
          }
        }
      }
    }
    return table;
  }

  // RFC 4180 CSV serialization via `CsvWriter`: header row followed by typed rows.
  // Booleans serialize as `"true"` / `"false"`.
  toCsv(): StringBuffer {
    let cols = this.colCount();
    let rows = this.rowCount();
    let est = (rows + 1) * cols * 8;
    let out = new StringBuffer(est if est > 64 else 64);
    if (cols == 0) return out;
    let writer = new CsvWriter(out, 0u8);
    for (let c: isize = 0; c < cols; c += 1) {
      writer.writeField(this.names.getUnchecked(c));
    }
    writer.endRow();

    let cellBuf = new StringBuffer(32);
    let trueView = StringView.fromCString("true" as usize);
    let falseView = StringView.fromCString("false" as usize);
    for (let r: isize = 0; r < rows; r += 1) {
      for (let c: isize = 0; c < cols; c += 1) {
        let k = this.kinds.getUnchecked(c);
        let slot = this.slotIndices.getUnchecked(c);
        if (k == ColumnKind.Int64) {
          cellBuf.clear();
          cellBuf.appendI64(this.getI64Col(slot).getUnchecked(r));
          writer.writeField(cellBuf.view());
        } else if (k == ColumnKind.Float64) {
          cellBuf.clear();
          formatF64Compact(cellBuf, this.getF64Col(slot).getUnchecked(r));
          writer.writeField(cellBuf.view());
        } else if (k == ColumnKind.Str) {
          writer.writeField(this.getStrCol(slot).getUnchecked(r));
        } else {
          let b = this.getBoolCol(slot).getUnchecked(r) != 0u8;
          writer.writeField(trueView if b else falseView);
        }
      }
      writer.endRow();
    }
    return out;
  }

  // ---------- Vectorized / SIMD Aggregations ----------

  // 2-wide `f64x2` SIMD sum over contiguous `Float64` column buffer + scalar tail.
  sumF64(colIdx: isize): f64 {
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    let ptr = vec.data;
    let i: isize = 0;
    let vAcc = f64x2Splat(0.0);
    let vecEnd = n & (-2);
    while (i < vecEnd) {
      let v = simdLoad128(&ptr[i]);
      vAcc = f64x2Add(vAcc, v);
      i += 2;
    }
    let acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      acc += ptr[i];
      i += 1;
    }
    return acc;
  }

  meanF64(colIdx: isize): f64 {
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    if (n == 0) return 0.0;
    return this.sumF64(colIdx) / (n as f64);
  }

  minF64(colIdx: isize): f64 {
    require this.rowCount() > 0;
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    if (n == 0) panic("Table.minF64: empty column" as u8*);
    let ptr = vec.data;
    let best = ptr[0];
    for (let i: isize = 1; i < n; i += 1) {
      let v = ptr[i];
      if (v < best) best = v;
    }
    return best;
  }

  maxF64(colIdx: isize): f64 {
    require this.rowCount() > 0;
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    if (n == 0) panic("Table.maxF64: empty column" as u8*);
    let ptr = vec.data;
    let best = ptr[0];
    for (let i: isize = 1; i < n; i += 1) {
      let v = ptr[i];
      if (v > best) best = v;
    }
    return best;
  }

  // Population variance using 2-wide `f64x2` SIMD accumulator + scalar tail.
  // Returns 0.0 for an empty column.
  varianceF64(colIdx: isize): f64 {
    ensure result >= 0.0;
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    if (n == 0) return 0.0;
    let mean = this.meanF64(colIdx);
    let ptr = vec.data;
    let i: isize = 0;
    let vMean = f64x2Splat(mean);
    let vAcc = f64x2Splat(0.0);
    let vecEnd = n & (-2);
    while (i < vecEnd) {
      let diff = f64x2Sub(simdLoad128(&ptr[i]), vMean);
      vAcc = f64x2Add(vAcc, f64x2Mul(diff, diff));
      i += 2;
    }
    let acc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      let d = ptr[i] - mean;
      acc += d * d;
      i += 1;
    }
    return acc / (n as f64);
  }

  // Two-pass descriptive statistics over a `Float64` column (population stddev).
  // Returns a zeroed `ColSummary` when `rowCount() == 0`.
  describeF64(colIdx: isize): ColSummary {
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    if (n == 0) {
      return ColSummary {
        count: 0,
        sum: 0.0,
        mean: 0.0,
        min: 0.0,
        max: 0.0,
        stddev: 0.0,
      };
    }
    let ptr = vec.data;
    let sum = ptr[0];
    let minVal = ptr[0];
    let maxVal = ptr[0];
    for (let i: isize = 1; i < n; i += 1) {
      let v = ptr[i];
      sum += v;
      if (v < minVal) minVal = v;
      if (v > maxVal) maxVal = v;
    }
    let mean = sum / (n as f64);
    let i: isize = 0;
    let vMean = f64x2Splat(mean);
    let vAcc = f64x2Splat(0.0);
    let vecEnd = n & (-2);
    while (i < vecEnd) {
      let diff = f64x2Sub(simdLoad128(&ptr[i]), vMean);
      vAcc = f64x2Add(vAcc, f64x2Mul(diff, diff));
      i += 2;
    }
    let varAcc = f64x2Extract(vAcc, 0) + f64x2Extract(vAcc, 1);
    while (i < n) {
      let d = ptr[i] - mean;
      varAcc += d * d;
      i += 1;
    }
    return ColSummary {
      count: n,
      sum: sum,
      mean: mean,
      min: minVal,
      max: maxVal,
      stddev: sqrt(varAcc / (n as f64)),
    };
  }

  sumI64(colIdx: isize): i64 {
    let slot = this.expectKind(colIdx, ColumnKind.Int64);
    let vec = this.getI64Col(slot);
    let n = vec.len;
    let ptr = vec.data;
    let acc: i64 = 0;
    for (let i: isize = 0; i < n; i += 1) {
      acc += ptr[i];
    }
    return acc;
  }

  minI64(colIdx: isize): i64 {
    require this.rowCount() > 0;
    let slot = this.expectKind(colIdx, ColumnKind.Int64);
    let vec = this.getI64Col(slot);
    let n = vec.len;
    if (n == 0) panic("Table.minI64: empty column" as u8*);
    let ptr = vec.data;
    let best = ptr[0];
    for (let i: isize = 1; i < n; i += 1) {
      let v = ptr[i];
      if (v < best) best = v;
    }
    return best;
  }

  maxI64(colIdx: isize): i64 {
    require this.rowCount() > 0;
    let slot = this.expectKind(colIdx, ColumnKind.Int64);
    let vec = this.getI64Col(slot);
    let n = vec.len;
    if (n == 0) panic("Table.maxI64: empty column" as u8*);
    let ptr = vec.data;
    let best = ptr[0];
    for (let i: isize = 1; i < n; i += 1) {
      let v = ptr[i];
      if (v > best) best = v;
    }
    return best;
  }

  countWhereF64(colIdx: isize, pred: (f64) => bool): isize rethrows {
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let n = vec.len;
    let ptr = vec.data;
    let count: isize = 0;
    for (let i: isize = 0; i < n; i += 1) {
      if (pred(ptr[i])) count += 1;
    }
    return count;
  }

  // ---------- Relational Operations ----------

  filterRows(pred: (Table, isize) => bool): Table rethrows {
    let out = this.cloneSchema();
    let cols = this.colCount();
    let rows = this.rowCount();
    for (let r: isize = 0; r < rows; r += 1) {
      if (pred(this, r)) {
        for (let c: isize = 0; c < cols; c += 1) {
          this.copyCell(c, r, out, c);
        }
      }
    }
    return out;
  }

  selectColumns(colIndices: isize[]): Table {
    let out = Table.create();
    let rows = this.rowCount();
    for (let i: isize = 0; i < colIndices.len; i += 1) {
      let srcCol = colIndices.data[i];
      this.checkCol(srcCol);
      let dstCol = out.addColumnOfKind(this.names.getUnchecked(srcCol), this.columnKind(srcCol));
      for (let r: isize = 0; r < rows; r += 1) {
        this.copyCell(srcCol, r, out, dstCol);
      }
    }
    return out;
  }

  sortByF64(colIdx: isize, ascending: bool): Table {
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let keyVec = this.getF64Col(slot);
    let rows = this.rowCount();
    let order = new Vector<isize>(rows if rows > 8 else 8);
    for (let r: isize = 0; r < rows; r += 1) {
      order.push(r);
    }
    if (rows > 1) {
      quickSortIdxF64(keyVec.data, order.data, 0, rows - 1, maxSortDepth(rows), ascending);
    }
    let out = this.cloneSchema();
    let cols = this.colCount();
    for (let i: isize = 0; i < rows; i += 1) {
      let srcRow = order.getUnchecked(i);
      for (let c: isize = 0; c < cols; c += 1) {
        this.copyCell(c, srcRow, out, c);
      }
    }
    return out;
  }

  sortByI64(colIdx: isize, ascending: bool): Table {
    let slot = this.expectKind(colIdx, ColumnKind.Int64);
    let keyVec = this.getI64Col(slot);
    let rows = this.rowCount();
    let order = new Vector<isize>(rows if rows > 8 else 8);
    for (let r: isize = 0; r < rows; r += 1) {
      order.push(r);
    }
    if (rows > 1) {
      quickSortIdxI64(keyVec.data, order.data, 0, rows - 1, maxSortDepth(rows), ascending);
    }
    let out = this.cloneSchema();
    let cols = this.colCount();
    for (let i: isize = 0; i < rows; i += 1) {
      let srcRow = order.getUnchecked(i);
      for (let c: isize = 0; c < cols; c += 1) {
        this.copyCell(c, srcRow, out, c);
      }
    }
    return out;
  }

  // Groups rows by a `Str` or `Int64` key column and sums a `Float64` value column.
  // Returns a 2-column table `[keyColName, valColName]` preserving first-seen key order.
  groupBySumF64(keyColIdx: isize, valColIdx: isize): Table {
    this.checkCol(keyColIdx);
    let valSlot = this.expectKind(valColIdx, ColumnKind.Float64);
    let valVec = this.getF64Col(valSlot);
    let keyKind = this.columnKind(keyColIdx);
    let keyName = this.names.getUnchecked(keyColIdx);
    let valName = this.names.getUnchecked(valColIdx);
    let rows = this.rowCount();

    let out = Table.create();
    if (keyKind == ColumnKind.Str) {
      let keySlot = this.slotIndices.getUnchecked(keyColIdx);
      let keyVec = this.getStrCol(keySlot);
      out.addStrColumn(keyName);
      out.addF64Column(valName);
      let groups = new HashMap<StringView, isize>(rows if rows > 8 else 8);
      for (let r: isize = 0; r < rows; r += 1) {
        let k = keyVec.getUnchecked(r);
        let v = valVec.getUnchecked(r);
        let existing = groups.getOr(k, -1);
        if (existing >= 0) {
          let dstSums = out.getF64Col(0);
          dstSums.setUnchecked(existing, dstSums.getUnchecked(existing) + v);
        } else {
          let idx = out.rowCount();
          groups.put(k, idx);
          out.pushStr(0, k);
          out.pushF64(1, v);
        }
      }
      return out;
    }

    if (keyKind == ColumnKind.Int64) {
      let keySlot = this.slotIndices.getUnchecked(keyColIdx);
      let keyVec = this.getI64Col(keySlot);
      out.addI64Column(keyName);
      out.addF64Column(valName);
      let groups = new HashMap<i64, isize>(rows if rows > 8 else 8);
      for (let r: isize = 0; r < rows; r += 1) {
        let k = keyVec.getUnchecked(r);
        let v = valVec.getUnchecked(r);
        let existing = groups.getOr(k, -1);
        if (existing >= 0) {
          let dstSums = out.getF64Col(0);
          dstSums.setUnchecked(existing, dstSums.getUnchecked(existing) + v);
        } else {
          let idx = out.rowCount();
          groups.put(k, idx);
          out.pushI64(0, k);
          out.pushF64(1, v);
        }
      }
      return out;
    }

    panic("Table.groupBySumF64: key column must be Str or Int64" as u8*);
    return out;
  }

  // Single-pass hash group-by over a `Str` or `Int64` key column aggregating a `Float64` column.
  // Returns a 6-column table `[key, count, sum, mean, min, max]` preserving first-seen key order.
  groupByAggF64(keyCol: isize, valCol: isize): Table {
    this.checkCol(keyCol);
    let valSlot = this.expectKind(valCol, ColumnKind.Float64);
    let valVec = this.getF64Col(valSlot);
    let keyKind = this.columnKind(keyCol);
    let rows = this.rowCount();

    let out = Table.create();
    let keyName = StringView.fromCString("key" as usize);
    let countName = StringView.fromCString("count" as usize);
    let sumName = StringView.fromCString("sum" as usize);
    let meanName = StringView.fromCString("mean" as usize);
    let minName = StringView.fromCString("min" as usize);
    let maxName = StringView.fromCString("max" as usize);

    if (keyKind == ColumnKind.Str) {
      let keySlot = this.slotIndices.getUnchecked(keyCol);
      let keyVec = this.getStrCol(keySlot);
      out.addStrColumn(keyName);
      let countCol = out.addI64Column(countName);
      let sumCol = out.addF64Column(sumName);
      let meanCol = out.addF64Column(meanName);
      let minCol = out.addF64Column(minName);
      let maxCol = out.addF64Column(maxName);
      let countSlot = out.slotIndices.getUnchecked(countCol);
      let sumSlot = out.slotIndices.getUnchecked(sumCol);
      let meanSlot = out.slotIndices.getUnchecked(meanCol);
      let minSlot = out.slotIndices.getUnchecked(minCol);
      let maxSlot = out.slotIndices.getUnchecked(maxCol);

      let groups = new HashMap<StringView, isize>(rows if rows > 8 else 8);
      for (let r: isize = 0; r < rows; r += 1) {
        let k = keyVec.getUnchecked(r);
        let v = valVec.getUnchecked(r);
        let existing = groups.getOr(k, -1);
        if (existing >= 0) {
          let counts = out.getI64Col(countSlot);
          let sums = out.getF64Col(sumSlot);
          let mins = out.getF64Col(minSlot);
          let maxs = out.getF64Col(maxSlot);
          counts.setUnchecked(existing, counts.getUnchecked(existing) + (1 as i64));
          sums.setUnchecked(existing, sums.getUnchecked(existing) + v);
          if (v < mins.getUnchecked(existing)) mins.setUnchecked(existing, v);
          if (v > maxs.getUnchecked(existing)) maxs.setUnchecked(existing, v);
        } else {
          let idx = out.rowCount();
          groups.put(k, idx);
          out.pushStr(0, k);
          out.pushI64(countCol, 1 as i64);
          out.pushF64(sumCol, v);
          out.pushF64(meanCol, v);
          out.pushF64(minCol, v);
          out.pushF64(maxCol, v);
        }
      }
      let numGroups = out.rowCount();
      let counts = out.getI64Col(countSlot);
      let sums = out.getF64Col(sumSlot);
      let means = out.getF64Col(meanSlot);
      for (let g: isize = 0; g < numGroups; g += 1) {
        means.setUnchecked(g, sums.getUnchecked(g) / (counts.getUnchecked(g) as f64));
      }
      return out;
    }

    if (keyKind == ColumnKind.Int64) {
      let keySlot = this.slotIndices.getUnchecked(keyCol);
      let keyVec = this.getI64Col(keySlot);
      out.addI64Column(keyName);
      let countCol = out.addI64Column(countName);
      let sumCol = out.addF64Column(sumName);
      let meanCol = out.addF64Column(meanName);
      let minCol = out.addF64Column(minName);
      let maxCol = out.addF64Column(maxName);
      let countSlot = out.slotIndices.getUnchecked(countCol);
      let sumSlot = out.slotIndices.getUnchecked(sumCol);
      let meanSlot = out.slotIndices.getUnchecked(meanCol);
      let minSlot = out.slotIndices.getUnchecked(minCol);
      let maxSlot = out.slotIndices.getUnchecked(maxCol);

      let groups = new HashMap<i64, isize>(rows if rows > 8 else 8);
      for (let r: isize = 0; r < rows; r += 1) {
        let k = keyVec.getUnchecked(r);
        let v = valVec.getUnchecked(r);
        let existing = groups.getOr(k, -1);
        if (existing >= 0) {
          let counts = out.getI64Col(countSlot);
          let sums = out.getF64Col(sumSlot);
          let mins = out.getF64Col(minSlot);
          let maxs = out.getF64Col(maxSlot);
          counts.setUnchecked(existing, counts.getUnchecked(existing) + (1 as i64));
          sums.setUnchecked(existing, sums.getUnchecked(existing) + v);
          if (v < mins.getUnchecked(existing)) mins.setUnchecked(existing, v);
          if (v > maxs.getUnchecked(existing)) maxs.setUnchecked(existing, v);
        } else {
          let idx = out.rowCount();
          groups.put(k, idx);
          out.pushI64(0, k);
          out.pushI64(countCol, 1 as i64);
          out.pushF64(sumCol, v);
          out.pushF64(meanCol, v);
          out.pushF64(minCol, v);
          out.pushF64(maxCol, v);
        }
      }
      let numGroups = out.rowCount();
      let counts = out.getI64Col(countSlot);
      let sums = out.getF64Col(sumSlot);
      let means = out.getF64Col(meanSlot);
      for (let g: isize = 0; g < numGroups; g += 1) {
        means.setUnchecked(g, sums.getUnchecked(g) / (counts.getUnchecked(g) as f64));
      }
      return out;
    }

    panic("Table.groupByAggF64: key column must be Str or Int64" as u8*);
    return out;
  }

  // Multi-column group-by summing `valCol` (`Float64`) grouped by `(keyCol1, keyCol2)`
  // (`Int64` or `Str` in either column), preserving first-seen group order.
  // Returns a 3-column table `[key1Name, key2Name, "sum"]`.
  // Null keys form their own distinct group; null values in `valCol` are skipped.
  groupByPairSumF64(keyCol1: isize, keyCol2: isize, valCol: isize): Table {
    this.checkCol(keyCol1);
    this.checkCol(keyCol2);
    let valSlot = this.expectKind(valCol, ColumnKind.Float64);
    let valVec = this.getF64Col(valSlot);
    let k1Kind = this.columnKind(keyCol1);
    let k2Kind = this.columnKind(keyCol2);
    if (k1Kind != ColumnKind.Int64 && k1Kind != ColumnKind.Str) {
      panic("Table.groupByPairSumF64: keyCol1 must be Int64 or Str" as u8*);
    }
    if (k2Kind != ColumnKind.Int64 && k2Kind != ColumnKind.Str) {
      panic("Table.groupByPairSumF64: keyCol2 must be Int64 or Str" as u8*);
    }
    let k1Slot = this.slotIndices.getUnchecked(keyCol1);
    let k2Slot = this.slotIndices.getUnchecked(keyCol2);
    let rows = this.rowCount();

    let out = Table.create();
    out.addColumnOfKind(this.names.getUnchecked(keyCol1), k1Kind);
    out.addColumnOfKind(this.names.getUnchecked(keyCol2), k2Kind);
    let sumCol = out.addF64Column(StringView.fromCString("sum" as usize));
    let sumSlot = out.slotIndices.getUnchecked(sumCol);

    if (rows == 0) return out;

    let heads = new HashMap<u64, isize>(rows if rows > 8 else 8);
    let nextGroup = new Vector<isize>(rows if rows > 8 else 8);
    let nullHash1: u64 = 0x517cc1b727220a95 as u64;
    let nullHash2: u64 = 0x243f6a8885a308d3 as u64;

    for (let r: isize = 0; r < rows; r += 1) {
      let k1Null = this.isNullUnchecked(keyCol1, r);
      let k2Null = this.isNullUnchecked(keyCol2, r);
      let k1I64: i64 = 0 as i64;
      let k1Str = StringView.new(0, 0);
      let h1: u64 = nullHash1;
      if (!k1Null) {
        if (k1Kind == ColumnKind.Int64) {
          k1I64 = this.getI64Col(k1Slot).getUnchecked(r);
          h1 = hashInteger(k1I64);
        } else {
          k1Str = this.getStrCol(k1Slot).getUnchecked(r);
          h1 = k1Str.hash();
        }
      }
      let k2I64: i64 = 0 as i64;
      let k2Str = StringView.new(0, 0);
      let h2: u64 = nullHash2;
      if (!k2Null) {
        if (k2Kind == ColumnKind.Int64) {
          k2I64 = this.getI64Col(k2Slot).getUnchecked(r);
          h2 = hashInteger(k2I64);
        } else {
          k2Str = this.getStrCol(k2Slot).getUnchecked(r);
          h2 = k2Str.hash();
        }
      }
      let combined = mixPairHash(h1, h2);
      let g = heads.getOr(combined, -1);
      let found: isize = -1;
      while (g >= 0) {
        let eq1 = false;
        let outNull1 = out.isNullUnchecked(0, g);
        if (k1Null && outNull1) {
          eq1 = true;
        } else if (!k1Null && !outNull1) {
          if (k1Kind == ColumnKind.Int64) {
            eq1 = out.getI64Col(0).getUnchecked(g) == k1I64;
          } else {
            eq1 = out.getStrCol(0).getUnchecked(g).equals(k1Str);
          }
        }
        if (eq1) {
          let eq2 = false;
          let outNull2 = out.isNullUnchecked(1, g);
          if (k2Null && outNull2) {
            eq2 = true;
          } else if (!k2Null && !outNull2) {
            let outK2Slot = out.slotIndices.getUnchecked(1);
            if (k2Kind == ColumnKind.Int64) {
              eq2 = out.getI64Col(outK2Slot).getUnchecked(g) == k2I64;
            } else {
              eq2 = out.getStrCol(outK2Slot).getUnchecked(g).equals(k2Str);
            }
          }
          if (eq2) {
            found = g;
            break;
          }
        }
        g = nextGroup.getUnchecked(g);
      }

      let valIsNull = this.isNullUnchecked(valCol, r);
      let v = 0.0 if valIsNull else valVec.getUnchecked(r);
      if (found >= 0) {
        if (!valIsNull) {
          let dstSums = out.getF64Col(sumSlot);
          dstSums.setUnchecked(found, dstSums.getUnchecked(found) + v);
        }
      } else {
        let newIdx = out.rowCount();
        if (k1Null) {
          out.pushNull(0);
        } else if (k1Kind == ColumnKind.Int64) {
          out.pushI64(0, k1I64);
        } else {
          out.pushStr(0, k1Str);
        }
        if (k2Null) {
          out.pushNull(1);
        } else if (k2Kind == ColumnKind.Int64) {
          out.pushI64(1, k2I64);
        } else {
          out.pushStr(1, k2Str);
        }
        out.pushF64(sumCol, v);
        let prev = heads.getOr(combined, -1);
        nextGroup.push(prev);
        heads.put(combined, newIdx);
      }
    }

    return out;
  }

  // Hash inner join on `Int64` keys.
  // Output schema contains all columns of `this`, followed by all columns of `other` except `rightKeyCol`.
  innerJoinOnI64(other: Table, leftKeyCol: isize, rightKeyCol: isize): Table {
    let leftKeySlot = this.expectKind(leftKeyCol, ColumnKind.Int64);
    let rightKeySlot = other.expectKind(rightKeyCol, ColumnKind.Int64);
    let leftKeys = this.getI64Col(leftKeySlot);
    let rightKeys = other.getI64Col(rightKeySlot);
    let leftRows = this.rowCount();
    let rightRows = other.rowCount();
    let leftCols = this.names.len;
    let rightCols = other.names.len;

    let out = Table.create();
    for (let c: isize = 0; c < leftCols; c += 1) {
      out.addColumnOfKind(this.names.getUnchecked(c), this.columnKind(c));
    }
    for (let c: isize = 0; c < rightCols; c += 1) {
      if (c != rightKeyCol) {
        out.addColumnOfKind(other.names.getUnchecked(c), other.columnKind(c));
      }
    }

    if (leftRows == 0 || rightRows == 0) return out;

    // Build intrusive hash index over `other` in reverse so matches emit in right-table order.
    let heads = new HashMap<i64, isize>(rightRows if rightRows > 8 else 8);
    let nextRow = new Vector<isize>(rightRows);
    for (let r: isize = 0; r < rightRows; r += 1) {
      nextRow.push(-1);
    }
    let ri = rightRows - 1;
    while (ri >= 0) {
      let rk = rightKeys.getUnchecked(ri);
      let prev = heads.getOr(rk, -1);
      nextRow.setUnchecked(ri, prev);
      heads.put(rk, ri);
      ri -= 1;
    }

    // Probe left side.
    for (let l: isize = 0; l < leftRows; l += 1) {
      let lk = leftKeys.getUnchecked(l);
      let r = heads.getOr(lk, -1);
      while (r >= 0) {
        let dstCol: isize = 0;
        for (let c: isize = 0; c < leftCols; c += 1) {
          this.copyCell(c, l, out, dstCol);
          dstCol += 1;
        }
        for (let c: isize = 0; c < rightCols; c += 1) {
          if (c != rightKeyCol) {
            other.copyCell(c, r, out, dstCol);
            dstCol += 1;
          }
        }
        r = nextRow.getUnchecked(r);
      }
    }

    return out;
  }

  // Hash left outer join on `Int64` keys.
  // Output schema: all columns of `this`, all columns of `other` except `rightKeyCol`, plus `"_matched"` (`Bool`).
  // Unmatched left rows receive default sentinel values (`0i64`, `0.0`, `""`, `false`) for right columns.
  leftJoinOnI64(other: Table, leftKeyCol: isize, rightKeyCol: isize): Table {
    let leftKeySlot = this.expectKind(leftKeyCol, ColumnKind.Int64);
    let rightKeySlot = other.expectKind(rightKeyCol, ColumnKind.Int64);
    let leftKeys = this.getI64Col(leftKeySlot);
    let rightKeys = other.getI64Col(rightKeySlot);
    let leftRows = this.rowCount();
    let rightRows = other.rowCount();
    let leftCols = this.names.len;
    let rightCols = other.names.len;

    let out = Table.create();
    for (let c: isize = 0; c < leftCols; c += 1) {
      out.addColumnOfKind(this.names.getUnchecked(c), this.columnKind(c));
    }
    for (let c: isize = 0; c < rightCols; c += 1) {
      if (c != rightKeyCol) {
        out.addColumnOfKind(other.names.getUnchecked(c), other.columnKind(c));
      }
    }
    let matchedCol = out.addBoolColumn(StringView.fromCString("_matched" as usize));

    if (leftRows == 0) return out;

    let heads = new HashMap<i64, isize>(rightRows if rightRows > 8 else 8);
    let nextRow = new Vector<isize>(rightRows if rightRows > 0 else 1);
    if (rightRows > 0) {
      for (let r: isize = 0; r < rightRows; r += 1) {
        nextRow.push(-1);
      }
      let ri = rightRows - 1;
      while (ri >= 0) {
        let rk = rightKeys.getUnchecked(ri);
        let prev = heads.getOr(rk, -1);
        nextRow.setUnchecked(ri, prev);
        heads.put(rk, ri);
        ri -= 1;
      }
    }

    for (let l: isize = 0; l < leftRows; l += 1) {
      let lk = leftKeys.getUnchecked(l);
      let r = heads.getOr(lk, -1) if rightRows > 0 else -1;
      if (r < 0) {
        let dstCol: isize = 0;
        for (let c: isize = 0; c < leftCols; c += 1) {
          this.copyCell(c, l, out, dstCol);
          dstCol += 1;
        }
        for (let c: isize = 0; c < rightCols; c += 1) {
          if (c != rightKeyCol) {
            this.pushDefaultCell(out, dstCol);
            dstCol += 1;
          }
        }
        out.pushBool(matchedCol, false);
      } else {
        while (r >= 0) {
          let dstCol: isize = 0;
          for (let c: isize = 0; c < leftCols; c += 1) {
            this.copyCell(c, l, out, dstCol);
            dstCol += 1;
          }
          for (let c: isize = 0; c < rightCols; c += 1) {
            if (c != rightKeyCol) {
              other.copyCell(c, r, out, dstCol);
              dstCol += 1;
            }
          }
          out.pushBool(matchedCol, true);
          r = nextRow.getUnchecked(r);
        }
      }
    }

    return out;
  }

  // Hash full outer join on `Int64` keys.
  // Output schema: all columns of `this`, followed by all columns of `other` except `rightKeyCol`.
  // Matched pairs emit left row + right non-key cols; unmatched left rows have right cols null;
  // unmatched right rows (in right-table order) have left cols null. Null keys never match.
  fullOuterJoinOnI64(other: Table, leftKeyCol: isize, rightKeyCol: isize): Table {
    let leftKeySlot = this.expectKind(leftKeyCol, ColumnKind.Int64);
    let rightKeySlot = other.expectKind(rightKeyCol, ColumnKind.Int64);
    let leftKeys = this.getI64Col(leftKeySlot);
    let rightKeys = other.getI64Col(rightKeySlot);
    let leftRows = this.rowCount();
    let rightRows = other.rowCount();
    let leftCols = this.names.len;
    let rightCols = other.names.len;

    let out = Table.create();
    for (let c: isize = 0; c < leftCols; c += 1) {
      out.addColumnOfKind(this.names.getUnchecked(c), this.columnKind(c));
    }
    for (let c: isize = 0; c < rightCols; c += 1) {
      if (c != rightKeyCol) {
        out.addColumnOfKind(other.names.getUnchecked(c), other.columnKind(c));
      }
    }

    let heads = new HashMap<i64, isize>(rightRows if rightRows > 8 else 8);
    let nextRow = new Vector<isize>(rightRows if rightRows > 0 else 1);
    let rightMatched = new Vector<u8>(rightRows if rightRows > 0 else 1);
    if (rightRows > 0) {
      for (let r: isize = 0; r < rightRows; r += 1) {
        nextRow.push(-1);
        rightMatched.push(0u8);
      }
      let ri = rightRows - 1;
      while (ri >= 0) {
        if (!other.isNullUnchecked(rightKeyCol, ri)) {
          let rk = rightKeys.getUnchecked(ri);
          let prev = heads.getOr(rk, -1);
          nextRow.setUnchecked(ri, prev);
          heads.put(rk, ri);
        }
        ri -= 1;
      }
    }

    // Probe left side.
    for (let l: isize = 0; l < leftRows; l += 1) {
      let r: isize = -1;
      if (rightRows > 0 && !this.isNullUnchecked(leftKeyCol, l)) {
        r = heads.getOr(leftKeys.getUnchecked(l), -1);
      }
      if (r < 0) {
        let dstCol: isize = 0;
        for (let c: isize = 0; c < leftCols; c += 1) {
          this.copyCell(c, l, out, dstCol);
          dstCol += 1;
        }
        for (let c: isize = 0; c < rightCols; c += 1) {
          if (c != rightKeyCol) {
            out.pushNull(dstCol);
            dstCol += 1;
          }
        }
      } else {
        while (r >= 0) {
          rightMatched.setUnchecked(r, 1u8);
          let dstCol: isize = 0;
          for (let c: isize = 0; c < leftCols; c += 1) {
            this.copyCell(c, l, out, dstCol);
            dstCol += 1;
          }
          for (let c: isize = 0; c < rightCols; c += 1) {
            if (c != rightKeyCol) {
              other.copyCell(c, r, out, dstCol);
              dstCol += 1;
            }
          }
          r = nextRow.getUnchecked(r);
        }
      }
    }

    // Emit unmatched right rows in original right-table order.
    for (let r: isize = 0; r < rightRows; r += 1) {
      if (rightMatched.getUnchecked(r) == 0u8) {
        let dstCol: isize = 0;
        for (let c: isize = 0; c < leftCols; c += 1) {
          out.pushNull(dstCol);
          dstCol += 1;
        }
        for (let c: isize = 0; c < rightCols; c += 1) {
          if (c != rightKeyCol) {
            other.copyCell(c, r, out, dstCol);
            dstCol += 1;
          }
        }
      }
    }

    return out;
  }

  // Hash inner join on `Str` keys (preserving duplicate keys and skipping null keys).
  // Output schema contains all columns of `this`, followed by all columns of `other` except `rightKeyCol`.
  innerJoinOnStr(other: Table, leftKeyCol: isize, rightKeyCol: isize): Table {
    let leftKeySlot = this.expectKind(leftKeyCol, ColumnKind.Str);
    let rightKeySlot = other.expectKind(rightKeyCol, ColumnKind.Str);
    let leftKeys = this.getStrCol(leftKeySlot);
    let rightKeys = other.getStrCol(rightKeySlot);
    let leftRows = this.rowCount();
    let rightRows = other.rowCount();
    let leftCols = this.names.len;
    let rightCols = other.names.len;

    let out = Table.create();
    for (let c: isize = 0; c < leftCols; c += 1) {
      out.addColumnOfKind(this.names.getUnchecked(c), this.columnKind(c));
    }
    for (let c: isize = 0; c < rightCols; c += 1) {
      if (c != rightKeyCol) {
        out.addColumnOfKind(other.names.getUnchecked(c), other.columnKind(c));
      }
    }

    if (leftRows == 0 || rightRows == 0) return out;

    // Build intrusive hash index over `other` in reverse so matches emit in right-table order.
    let heads = new HashMap<StringView, isize>(rightRows if rightRows > 8 else 8);
    let nextRow = new Vector<isize>(rightRows);
    for (let r: isize = 0; r < rightRows; r += 1) {
      nextRow.push(-1);
    }
    let ri = rightRows - 1;
    while (ri >= 0) {
      if (!other.isNullUnchecked(rightKeyCol, ri)) {
        let rk = rightKeys.getUnchecked(ri);
        let prev = heads.getOr(rk, -1);
        nextRow.setUnchecked(ri, prev);
        heads.put(rk, ri);
      }
      ri -= 1;
    }

    // Probe left side, skipping null keys.
    for (let l: isize = 0; l < leftRows; l += 1) {
      if (!this.isNullUnchecked(leftKeyCol, l)) {
        let lk = leftKeys.getUnchecked(l);
        let r = heads.getOr(lk, -1);
        while (r >= 0) {
          let dstCol: isize = 0;
          for (let c: isize = 0; c < leftCols; c += 1) {
            this.copyCell(c, l, out, dstCol);
            dstCol += 1;
          }
          for (let c: isize = 0; c < rightCols; c += 1) {
            if (c != rightKeyCol) {
              other.copyCell(c, r, out, dstCol);
              dstCol += 1;
            }
          }
          r = nextRow.getUnchecked(r);
        }
      }
    }

    return out;
  }

  // Hash left outer join on `Str` keys (preserving duplicate keys; null keys never match).
  // Output schema: all columns of `this`, followed by all columns of `other` except `rightKeyCol`.
  // Unmatched left rows receive null values for all right columns.
  leftJoinOnStr(other: Table, leftKeyCol: isize, rightKeyCol: isize): Table {
    let leftKeySlot = this.expectKind(leftKeyCol, ColumnKind.Str);
    let rightKeySlot = other.expectKind(rightKeyCol, ColumnKind.Str);
    let leftKeys = this.getStrCol(leftKeySlot);
    let rightKeys = other.getStrCol(rightKeySlot);
    let leftRows = this.rowCount();
    let rightRows = other.rowCount();
    let leftCols = this.names.len;
    let rightCols = other.names.len;

    let out = Table.create();
    for (let c: isize = 0; c < leftCols; c += 1) {
      out.addColumnOfKind(this.names.getUnchecked(c), this.columnKind(c));
    }
    for (let c: isize = 0; c < rightCols; c += 1) {
      if (c != rightKeyCol) {
        out.addColumnOfKind(other.names.getUnchecked(c), other.columnKind(c));
      }
    }

    if (leftRows == 0) return out;

    let heads = new HashMap<StringView, isize>(rightRows if rightRows > 8 else 8);
    let nextRow = new Vector<isize>(rightRows if rightRows > 0 else 1);
    if (rightRows > 0) {
      for (let r: isize = 0; r < rightRows; r += 1) {
        nextRow.push(-1);
      }
      let ri = rightRows - 1;
      while (ri >= 0) {
        if (!other.isNullUnchecked(rightKeyCol, ri)) {
          let rk = rightKeys.getUnchecked(ri);
          let prev = heads.getOr(rk, -1);
          nextRow.setUnchecked(ri, prev);
          heads.put(rk, ri);
        }
        ri -= 1;
      }
    }

    for (let l: isize = 0; l < leftRows; l += 1) {
      let r: isize = -1;
      if (rightRows > 0 && !this.isNullUnchecked(leftKeyCol, l)) {
        r = heads.getOr(leftKeys.getUnchecked(l), -1);
      }
      if (r < 0) {
        let dstCol: isize = 0;
        for (let c: isize = 0; c < leftCols; c += 1) {
          this.copyCell(c, l, out, dstCol);
          dstCol += 1;
        }
        for (let c: isize = 0; c < rightCols; c += 1) {
          if (c != rightKeyCol) {
            out.pushNull(dstCol);
            dstCol += 1;
          }
        }
      } else {
        while (r >= 0) {
          let dstCol: isize = 0;
          for (let c: isize = 0; c < leftCols; c += 1) {
            this.copyCell(c, l, out, dstCol);
            dstCol += 1;
          }
          for (let c: isize = 0; c < rightCols; c += 1) {
            if (c != rightKeyCol) {
              other.copyCell(c, r, out, dstCol);
              dstCol += 1;
            }
          }
          r = nextRow.getUnchecked(r);
        }
      }
    }

    return out;
  }

  // ---------- SQL Window Functions ----------

  // Trailing rolling mean over `[i - windowSize + 1 .. i]`.
  // Returns a 1-column `Table` (`"rolling_mean"`, Float64). Emits null for incomplete leading rows
  // (`i < windowSize - 1`) or windows containing only nulls; otherwise mean of non-null values.
  rollingMeanF64(colIdx: isize, windowSize: isize): Table {
    if (windowSize <= 0) {
      panic("Table.rollingMeanF64: windowSize must be > 0" as u8*);
    }
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let rows = vec.len;
    let ptr = vec.data;

    let out = Table.create();
    let dstCol = out.addF64Column(StringView.fromCString("rolling_mean" as usize));
    for (let i: isize = 0; i < rows; i += 1) {
      if (i < windowSize - 1) {
        out.pushNull(dstCol);
      } else {
        let start = i - windowSize + 1;
        let sum = 0.0;
        let count: isize = 0;
        for (let j: isize = start; j <= i; j += 1) {
          if (!this.isNullUnchecked(colIdx, j)) {
            sum += ptr[j];
            count += 1;
          }
        }
        if (count == 0) {
          out.pushNull(dstCol);
        } else {
          out.pushF64(dstCol, sum / (count as f64));
        }
      }
    }
    return out;
  }

  // Shifts values backward by `offset` (`>= 0`) into a 1-column `Table` (`"lag"`, Float64).
  // Out-of-bounds leading rows receive `fillVal`; shifted null cells remain null.
  lagF64(colIdx: isize, offset: isize, fillVal: f64): Table {
    if (offset < 0) {
      panic("Table.lagF64: offset must be >= 0" as u8*);
    }
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let rows = vec.len;
    let ptr = vec.data;

    let out = Table.create();
    let dstCol = out.addF64Column(StringView.fromCString("lag" as usize));
    for (let i: isize = 0; i < rows; i += 1) {
      if (offset > i) {
        out.pushF64(dstCol, fillVal);
      } else {
        let src = i - offset;
        if (this.isNullUnchecked(colIdx, src)) {
          out.pushNull(dstCol);
        } else {
          out.pushF64(dstCol, ptr[src]);
        }
      }
    }
    return out;
  }

  // Shifts values forward by `offset` (`>= 0`) into a 1-column `Table` (`"lead"`, Float64).
  // Out-of-bounds trailing rows receive `fillVal`; shifted null cells remain null.
  leadF64(colIdx: isize, offset: isize, fillVal: f64): Table {
    if (offset < 0) {
      panic("Table.leadF64: offset must be >= 0" as u8*);
    }
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let rows = vec.len;
    let ptr = vec.data;

    let out = Table.create();
    let dstCol = out.addF64Column(StringView.fromCString("lead" as usize));
    for (let i: isize = 0; i < rows; i += 1) {
      if (offset >= rows - i) {
        out.pushF64(dstCol, fillVal);
      } else {
        let src = i + offset;
        if (this.isNullUnchecked(colIdx, src)) {
          out.pushNull(dstCol);
        } else {
          out.pushF64(dstCol, ptr[src]);
        }
      }
    }
    return out;
  }

  // 1-based SQL competition ranking (`1, 2, 2, 4` on ties) over a `Float64` column.
  // Returns a 1-column `Table` (`"rank"`, Int64); null inputs produce null ranks.
  rankF64(colIdx: isize, ascending: bool): Table {
    let slot = this.expectKind(colIdx, ColumnKind.Float64);
    let vec = this.getF64Col(slot);
    let rows = vec.len;
    let ptr = vec.data;

    let out = Table.create();
    let dstCol = out.addI64Column(StringView.fromCString("rank" as usize));
    if (rows == 0) return out;

    let order = new Vector<isize>(rows if rows > 8 else 8);
    let ranks = new Vector<i64>(rows if rows > 8 else 8);
    for (let r: isize = 0; r < rows; r += 1) {
      ranks.push(0 as i64);
      if (!this.isNullUnchecked(colIdx, r)) {
        order.push(r);
      }
    }

    let validCount = order.len;
    if (validCount > 1) {
      quickSortIdxF64(ptr, order.data, 0, validCount - 1, maxSortDepth(validCount), ascending);
    }

    let prevVal = 0.0;
    let currRank: i64 = 0 as i64;
    for (let k: isize = 0; k < validCount; k += 1) {
      let rowIdx = order.getUnchecked(k);
      let v = ptr[rowIdx];
      if (k == 0 || v != prevVal) {
        currRank = (k + 1) as i64;
      }
      ranks.setUnchecked(rowIdx, currRank);
      prevVal = v;
    }

    for (let r: isize = 0; r < rows; r += 1) {
      if (this.isNullUnchecked(colIdx, r)) {
        out.pushNull(dstCol);
      } else {
        out.pushI64(dstCol, ranks.getUnchecked(r));
      }
    }

    return out;
  }

  // Serializes rows as newline-delimited RFC 8259 JSON objects (`\n`-separated).
  // Properly escapes string characters and emits `null` for null cells and `NaN`/`±Inf` floats.
  toNdJson(): StringView {
    let cols = this.colCount();
    let rows = this.rowCount();
    if (cols == 0 || rows == 0) {
      return StringView.new(0, 0);
    }
    let est = rows * cols * 16;
    let out = new StringBuffer(est if est > 64 else 64);
    for (let r: isize = 0; r < rows; r += 1) {
      if (r > 0) out.appendByte(10);
      out.appendByte(123);
      for (let c: isize = 0; c < cols; c += 1) {
        if (c > 0) out.appendByte(44);
        writeJsonString(out, this.names.getUnchecked(c));
        out.appendByte(58);
        if (this.isNullUnchecked(c, r)) {
          out.appendCString("null" as u8*);
        } else {
          let k = this.kinds.getUnchecked(c);
          let slot = this.slotIndices.getUnchecked(c);
          if (k == ColumnKind.Int64) {
            out.appendI64(this.getI64Col(slot).getUnchecked(r));
          } else if (k == ColumnKind.Float64) {
            writeJsonNumber(out, this.getF64Col(slot).getUnchecked(r));
          } else if (k == ColumnKind.Str) {
            writeJsonString(out, this.getStrCol(slot).getUnchecked(r));
          } else {
            let b = this.getBoolCol(slot).getUnchecked(r) != 0u8;
            out.appendCString(("true" as u8*) if b else ("false" as u8*));
          }
        }
      }
      out.appendByte(125);
    }
    return out.view();
  }

  // Serializes the table into a compact little-endian columnar binary wire format ("MSCT"):
  // Header (16B): magic "MSCT" (0x4d,0x53,0x43,0x54), version (1u32), colCount (u32), rowCount (u32).
  // Per column: nameLen (u32), nameBytes, colType (u8), hasNulls (u8), optional nullBitmap (rowCount B),
  //   then packed data (rowCount*8 for Int64/Float64; len u32 + bytes per row for Str; rowCount B for Bool).
  // Trailer (4B): FNV-1a 32-bit checksum of all preceding bytes.
  toBinary(): ByteBuffer {
    let cols = this.colCount();
    let rows = this.rowCount();
    let est = 20 + cols * (16 + rows * 8);
    let buf = new ByteBuffer(est if est > 64 else 64);
    let scratch = alloc(8) as u8*;

    // Header (16 bytes)
    buf.writeByte(0x4d); // 'M'
    buf.writeByte(0x53); // 'S'
    buf.writeByte(0x43); // 'C'
    buf.writeByte(0x54); // 'T'
    buf.writeU32(1);
    buf.writeU32(cols as i32);
    buf.writeU32(rows as i32);

    for (let c: isize = 0; c < cols; c += 1) {
      let name = this.names.getUnchecked(c);
      buf.writeU32(name.len as i32);
      if (name.len > 0) {
        buf.writeBytes(name.data, name.len);
      }
      let kind = this.kinds.getUnchecked(c);
      let slot = this.slotIndices.getUnchecked(c);
      buf.writeByte(kind as i32);

      let rawNull = this.nullCols.getUnchecked(c);
      let hasNulls = false;
      if (rawNull != 0 && rows > 0) {
        let nv = rawNull as Vector<u8>;
        for (let r: isize = 0; r < rows; r += 1) {
          if (nv.getUnchecked(r) != 0u8) {
            hasNulls = true;
            break;
          }
        }
      }
      if (hasNulls) {
        buf.writeByte(1);
        let nv = rawNull as Vector<u8>;
        for (let r: isize = 0; r < rows; r += 1) {
          buf.writeByte(1 if nv.getUnchecked(r) != 0u8 else 0);
        }
      } else {
        buf.writeByte(0);
      }

      if (kind == ColumnKind.Int64) {
        let col = this.getI64Col(slot);
        for (let r: isize = 0; r < rows; r += 1) {
          writeI64LE(buf, col.getUnchecked(r));
        }
      } else if (kind == ColumnKind.Float64) {
        let col = this.getF64Col(slot);
        for (let r: isize = 0; r < rows; r += 1) {
          writeF64LE(buf, col.getUnchecked(r), scratch);
        }
      } else if (kind == ColumnKind.Str) {
        let col = this.getStrCol(slot);
        for (let r: isize = 0; r < rows; r += 1) {
          let s = col.getUnchecked(r);
          buf.writeU32(s.len as i32);
          if (s.len > 0) {
            buf.writeBytes(s.data, s.len);
          }
        }
      } else {
        let col = this.getBoolCol(slot);
        for (let r: isize = 0; r < rows; r += 1) {
          buf.writeByte(1 if col.getUnchecked(r) != 0u8 else 0);
        }
      }
    }

    let csum = fnv1a32(buf.data, buf.len);
    buf.writeU32(csum as i32);
    return buf;
  }

  // Decodes a `Table` from the "MSCT" binary wire format produced by `toBinary()`.
  // Validates magic, version, bounds, and FNV-1a 32-bit checksum before returning.
  static fromBinary(data: u8*, len: isize): Table throws Error {
    if ((data as usize) == 0 || len < 20) {
      throw makeInvalidInput("Table.fromBinary: buffer too short" as u8*);
    }
    let payloadEnd = len - 4;
    let expectedCsum = readU32LE(data, payloadEnd);
    let actualCsum = fnv1a32(data, payloadEnd);
    if (actualCsum != expectedCsum) {
      throw makeInvalidInput("Table.fromBinary: checksum mismatch" as u8*);
    }
    if (data[0] != 0x4du8 || data[1] != 0x53u8 || data[2] != 0x43u8 || data[3] != 0x54u8) {
      throw makeInvalidInput("Table.fromBinary: invalid magic" as u8*);
    }
    let version = readU32LE(data, 4);
    if (version != (1 as u32)) {
      throw makeInvalidInput("Table.fromBinary: unsupported version" as u8*);
    }
    let colCountU = readU32LE(data, 8);
    let rowCountU = readU32LE(data, 12);
    let colCount = colCountU as isize;
    let rowCount = rowCountU as isize;
    if (colCount < 0 || rowCount < 0) {
      throw makeInvalidInput("Table.fromBinary: invalid header dimensions" as u8*);
    }

    let out = Table.create();
    let scratch = alloc(8) as u8*;
    let pos: isize = 16;

    for (let c: isize = 0; c < colCount; c += 1) {
      if (payloadEnd - pos < 4) {
        throw makeInvalidInput("Table.fromBinary: truncated column name length" as u8*);
      }
      let nameLenU = readU32LE(data, pos);
      pos += 4;
      let nameLen = nameLenU as isize;
      if (nameLen < 0 || nameLen > payloadEnd - pos) {
        throw makeInvalidInput("Table.fromBinary: truncated column name" as u8*);
      }
      let name = copyStrToArena(data, pos, nameLen);
      pos += nameLen;

      if (payloadEnd - pos < 2) {
        throw makeInvalidInput("Table.fromBinary: truncated column header" as u8*);
      }
      let typeByte = data[pos] as i32;
      let hasNullsByte = data[pos + 1] as i32;
      pos += 2;

      if (hasNullsByte != 0 && hasNullsByte != 1) {
        throw makeInvalidInput("Table.fromBinary: invalid hasNulls flag" as u8*);
      }
      let kind = ColumnKind.Int64;
      if (typeByte == 0) {
        kind = ColumnKind.Int64;
      } else if (typeByte == 1) {
        kind = ColumnKind.Float64;
      } else if (typeByte == 2) {
        kind = ColumnKind.Str;
      } else if (typeByte == 3) {
        kind = ColumnKind.Bool;
      } else {
        throw makeInvalidInput("Table.fromBinary: invalid column type" as u8*);
      }

      let colIdx = out.addColumnOfKind(name, kind);
      let nullBitmapPos: isize = -1;
      if (hasNullsByte == 1) {
        if (rowCount > payloadEnd - pos) {
          throw makeInvalidInput("Table.fromBinary: truncated null bitmap" as u8*);
        }
        nullBitmapPos = pos;
        for (let r: isize = 0; r < rowCount; r += 1) {
          let nb = data[nullBitmapPos + r] as i32;
          if (nb != 0 && nb != 1) {
            throw makeInvalidInput("Table.fromBinary: invalid null bitmap byte" as u8*);
          }
        }
        pos += rowCount;
      }

      if (kind == ColumnKind.Int64) {
        if (rowCount > (payloadEnd - pos) / 8) {
          throw makeInvalidInput("Table.fromBinary: truncated Int64 column data" as u8*);
        }
        for (let r: isize = 0; r < rowCount; r += 1) {
          let v = readI64LE(data, pos);
          pos += 8;
          if (nullBitmapPos >= 0 && data[nullBitmapPos + r] != 0u8) {
            out.pushNull(colIdx);
          } else {
            out.pushI64(colIdx, v);
          }
        }
      } else if (kind == ColumnKind.Float64) {
        if (rowCount > (payloadEnd - pos) / 8) {
          throw makeInvalidInput("Table.fromBinary: truncated Float64 column data" as u8*);
        }
        for (let r: isize = 0; r < rowCount; r += 1) {
          let v = readF64LE(data, pos, scratch);
          pos += 8;
          if (nullBitmapPos >= 0 && data[nullBitmapPos + r] != 0u8) {
            out.pushNull(colIdx);
          } else {
            out.pushF64(colIdx, v);
          }
        }
      } else if (kind == ColumnKind.Str) {
        for (let r: isize = 0; r < rowCount; r += 1) {
          if (payloadEnd - pos < 4) {
            throw makeInvalidInput("Table.fromBinary: truncated string length" as u8*);
          }
          let sLenU = readU32LE(data, pos);
          pos += 4;
          let sLen = sLenU as isize;
          if (sLen < 0 || sLen > payloadEnd - pos) {
            throw makeInvalidInput("Table.fromBinary: truncated string bytes" as u8*);
          }
          if (nullBitmapPos >= 0 && data[nullBitmapPos + r] != 0u8) {
            out.pushNull(colIdx);
          } else {
            let s = copyStrToArena(data, pos, sLen);
            out.pushStr(colIdx, s);
          }
          pos += sLen;
        }
      } else {
        if (rowCount > payloadEnd - pos) {
          throw makeInvalidInput("Table.fromBinary: truncated Bool column data" as u8*);
        }
        for (let r: isize = 0; r < rowCount; r += 1) {
          let b = data[pos] != 0u8;
          pos += 1;
          if (nullBitmapPos >= 0 && data[nullBitmapPos + r] != 0u8) {
            out.pushNull(colIdx);
          } else {
            out.pushBool(colIdx, b);
          }
        }
      }
    }

    if (pos != payloadEnd) {
      throw makeInvalidInput("Table.fromBinary: trailing bytes in payload" as u8*);
    }

    return out;
  }
}
