// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone types, index sorting, JSON formatting, and binary codec helpers
// for `@modelscript/std/data/table`.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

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

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

export function makeInvalidInput(msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString(msg as usize));
}

export function isBoolTrue(s: String): bool {
  if (s.len == 1 && byteAt(s.data, 0) == 49u8) return true;
  if (s.len == 4) {
    let c0 = byteAt(s.data, 0);
    let c1 = byteAt(s.data, 1);
    let c2 = byteAt(s.data, 2);
    let c3 = byteAt(s.data, 3);
    if (c0 == 116u8 && c1 == 114u8 && c2 == 117u8 && c3 == 101u8) return true;
    if (c0 == 84u8 && c1 == 82u8 && c2 == 85u8 && c3 == 69u8) return true;
  }
  return false;
}

export function isBoolFalse(s: String): bool {
  if (s.len == 1 && byteAt(s.data, 0) == 48u8) return true;
  if (s.len == 5) {
    let c0 = byteAt(s.data, 0);
    let c1 = byteAt(s.data, 1);
    let c2 = byteAt(s.data, 2);
    let c3 = byteAt(s.data, 3);
    let c4 = byteAt(s.data, 4);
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
  unsafe {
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
}

function siftDownIdxF64(keys: f64*, order: isize*, lo: isize, start: isize, end: isize, ascending: bool): void {
  unsafe {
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
    unsafe {
      let tmp = order[lo + end];
      order[lo + end] = order[lo];
      order[lo] = tmp;
    }
    end -= 1;
    siftDownIdxF64(keys, order, lo, 0, end, ascending);
  }
}

export function quickSortIdxF64(keys: f64*, order: isize*, loIn: isize, hiIn: isize, depthIn: i32, ascending: bool): void {
  let lo = loIn;
  let hi = hiIn;
  let depth = depthIn;
  unsafe {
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
  }
  if (lo < hi) insertionSortIdxF64(keys, order, lo, hi, ascending);
}

function compareKeyI64(a: i64, b: i64, ascending: bool): i32 {
  if (a < b) return -1 if ascending else 1;
  if (a > b) return 1 if ascending else -1;
  return 0;
}

function insertionSortIdxI64(keys: i64*, order: isize*, lo: isize, hi: isize, ascending: bool): void {
  unsafe {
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
}

function siftDownIdxI64(keys: i64*, order: isize*, lo: isize, start: isize, end: isize, ascending: bool): void {
  unsafe {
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
    unsafe {
      let tmp = order[lo + end];
      order[lo + end] = order[lo];
      order[lo] = tmp;
    }
    end -= 1;
    siftDownIdxI64(keys, order, lo, 0, end, ascending);
  }
}

export function quickSortIdxI64(keys: i64*, order: isize*, loIn: isize, hiIn: isize, depthIn: i32, ascending: bool): void {
  let lo = loIn;
  let hi = hiIn;
  let depth = depthIn;
  unsafe {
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
  }
  if (lo < hi) insertionSortIdxI64(keys, order, lo, hi, ascending);
}

export function formatF64Compact(buf: StringBuffer, value: f64): void {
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
    let ch = byteAt(buf.buffer.data, i);
    if (ch == 46u8) {
      hasDot = true;
    } else if (ch == 101u8 || ch == 69u8) {
      hasExp = true;
    }
  }
  if (hasDot && !hasExp) {
    while (buf.buffer.len > startLen && byteAt(buf.buffer.data, buf.buffer.len - 1) == 48u8) {
      buf.buffer.len -= 1;
    }
    if (buf.buffer.len > startLen && byteAt(buf.buffer.data, buf.buffer.len - 1) == 46u8) {
      buf.buffer.len -= 1;
    }
    buf.terminate();
  }
}

function writeJsonHexByte(buf: StringBuffer, b: i32): void {
  let digits = "0123456789abcdef" as u8*;
  buf.appendByte(byteAt(digits, (b >> 4) & 15) as i32);
  buf.appendByte(byteAt(digits, b & 15) as i32);
}

export function writeJsonString(buf: StringBuffer, s: String): void {
  buf.appendByte(34);
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i) as i32;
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

export function writeJsonNumber(buf: StringBuffer, value: f64): void {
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

export function maxSortDepth(len: isize): i32 {
  let d = 0;
  let n = len;
  while (n > 1) {
    n = n >> 1;
    d += 1;
  }
  return d * 2;
}

export function fnv1a32(data: u8*, len: isize): u32 {
  let h: u32 = 2166136261 as u32;
  let prime: u32 = 16777619 as u32;
  for (let i: isize = 0; i < len; i += 1) {
    h = (h ^ (byteAt(data, i) as u32)) * prime;
  }
  return h;
}

export function mixPairHash(h1: u64, h2: u64): u64 {
  return h1 ^ (h2 + (0x9e3779b97f4a7c15 as u64) + (h1 << (6 as u64)) + (h1 >> (2 as u64)));
}

export function writeI64LE(buf: ByteBuffer, v: i64): void {
  let u = v as u64;
  buf.writeU32((u & (0xffffffff as u64)) as i32);
  buf.writeU32(((u >> (32 as u64)) & (0xffffffff as u64)) as i32);
}

export function readU32LE(data: u8*, pos: isize): u32 {
  unsafe {
    let b0 = data[pos] as u32;
    let b1 = (data[pos + 1] as u32) << (8 as u32);
    let b2 = (data[pos + 2] as u32) << (16 as u32);
    let b3 = (data[pos + 3] as u32) << (24 as u32);
    return b0 | b1 | b2 | b3;
  }
}

export function readI64LE(data: u8*, pos: isize): i64 {
  let lo = readU32LE(data, pos) as u64;
  let hi = readU32LE(data, pos + 4) as u64;
  return (lo | (hi << (32 as u64))) as i64;
}

export function writeF64LE(buf: ByteBuffer, v: f64, scratch: u8*): void {
  unsafe {
    store<f64>(scratch as usize, v);
  }
  buf.writeBytes(scratch, 8);
}

export function readF64LE(data: u8*, pos: isize, scratch: u8*): f64 {
  copyBytes(scratch as usize, (data as usize) + (pos as usize), 8);
  unsafe {
    return load<f64>(scratch as usize);
  }
}

export function copyStrToArena(data: u8*, pos: isize, strLen: isize): String {
  if (strLen <= 0) return String.new(0, 0);
  let dst = alloc(strLen as usize);
  copyBytes(dst, (data as usize) + (pos as usize), strLen as usize);
  return String.new(dst, strLen);
}
