// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy Safetensors binary format parser (L2, zero stage0 deps).
// Format: [u64le header_len][JSON UTF-8 header][raw aligned tensor bytes].
// Returns zero-copy ptr<u8> views directly into the input buffer.

import { stdAlloc, stdHostReadFile } from "../alloc/arena";

export const ST_DTYPE_UNKNOWN: i32 = 0;
export const ST_DTYPE_F32: i32 = 1;
export const ST_DTYPE_F16: i32 = 2;
export const ST_DTYPE_BF16: i32 = 3;
export const ST_DTYPE_F64: i32 = 4;
export const ST_DTYPE_I32: i32 = 5;
export const ST_DTYPE_I64: i32 = 6;
export const ST_DTYPE_U8: i32 = 7;
export const ST_DTYPE_F8E4M3: i32 = 8;
export const ST_DTYPE_F8E5M2: i32 = 9;

export struct SafetensorEntry {
  namePtr: usize;
  nameLen: i32;
  dtype: i32;
  rank: i32;
  shape: ptr<i32>;
  dataPtr: ptr<u8>;
  byteLen: i32;
}

export struct SafetensorsFile {
  basePtr: ptr<u8>;
  totalLen: i32;
  headerLen: i32;
  dataBaseOffset: i32;
  count: i32;
  entries: ptr<usize>;
}

function readU32Le(p: ptr<u8>, off: i32): i32 {
  return (p[off] as i32) | ((p[off + 1] as i32) << 8) | ((p[off + 2] as i32) << 16) | ((p[off + 3] as i32) << 24);
}

function skipWs(p: ptr<u8>, pos: i32, end: i32): i32 {
  let i: i32 = pos;
  while (i < end) {
    let c: i32 = p[i] as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i += 1;
    else break;
  }
  return i;
}

function parseJsonStrEnd(p: ptr<u8>, start: i32, end: i32): i32 {
  let i: i32 = start;
  while (i < end) {
    let c: i32 = p[i] as i32;
    if (c == 92) i += 2;
    else if (c == 34) return i;
    else i += 1;
  }
  return end;
}

function sliceEqBytes(a: ptr<u8>, aLen: i32, b: ptr<u8>, bLen: i32): bool {
  if (aLen != bLen) return false;
  for (let i: i32 = 0; i < aLen; i += 1) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

function parseDtype(p: ptr<u8>, len: i32): i32 {
  if (sliceEqBytes(p, len, "F32" as ptr<u8>, 3)) return ST_DTYPE_F32;
  if (sliceEqBytes(p, len, "F16" as ptr<u8>, 3)) return ST_DTYPE_F16;
  if (sliceEqBytes(p, len, "BF16" as ptr<u8>, 4)) return ST_DTYPE_BF16;
  if (sliceEqBytes(p, len, "F64" as ptr<u8>, 3)) return ST_DTYPE_F64;
  if (sliceEqBytes(p, len, "I32" as ptr<u8>, 3)) return ST_DTYPE_I32;
  if (sliceEqBytes(p, len, "I64" as ptr<u8>, 3)) return ST_DTYPE_I64;
  if (sliceEqBytes(p, len, "U8" as ptr<u8>, 2)) return ST_DTYPE_U8;
  if (sliceEqBytes(p, len, "F8_E4M3" as ptr<u8>, 7)) return ST_DTYPE_F8E4M3;
  if (sliceEqBytes(p, len, "F8_E5M2" as ptr<u8>, 7)) return ST_DTYPE_F8E5M2;
  return ST_DTYPE_UNKNOWN;
}

function parsePosInt(p: ptr<u8>, posPtr: ptr<i32>, end: i32): i32 {
  let i: i32 = skipWs(p, posPtr[0], end);
  let val: i32 = 0;
  while (i < end) {
    let c: i32 = p[i] as i32;
    if (c >= 48 && c <= 57) {
      val = val * 10 + (c - 48);
      i += 1;
    } else break;
  }
  posPtr[0] = i;
  return val;
}

function skipJsonValue(p: ptr<u8>, pos: i32, end: i32): i32 {
  let i: i32 = skipWs(p, pos, end);
  if (i >= end) return end;
  let c: i32 = p[i] as i32;
  if (c == 34) return parseJsonStrEnd(p, i + 1, end) + 1;
  if (c == 123 || c == 91) {
    let depth: i32 = 0;
    while (i < end) {
      let ch: i32 = p[i] as i32;
      if (ch == 34) {
        i = parseJsonStrEnd(p, i + 1, end) + 1;
        continue;
      }
      if (ch == 123 || ch == 91) depth += 1;
      else if (ch == 125 || ch == 93) {
        depth -= 1;
        if (depth == 0) return i + 1;
      }
      i += 1;
    }
    return end;
  }
  while (i < end) {
    let ch: i32 = p[i] as i32;
    if (ch == 44 || ch == 125 || ch == 93) break;
    i += 1;
  }
  return i;
}

export function safetensorsParse(buf: ptr<u8>, len: i32): SafetensorsFile {
  let fp: usize = stdAlloc(sizeof(SafetensorsFile));
  let f: SafetensorsFile = fp as SafetensorsFile;
  f.basePtr = buf;
  f.totalLen = len;
  f.headerLen = 0;
  f.dataBaseOffset = 0;
  f.count = 0;
  f.entries = 0 as ptr<usize>;
  if (len < 10) return f;
  let hLen: i32 = readU32Le(buf, 0);
  if (hLen <= 0 || 8 + hLen > len) return f;
  f.headerLen = hLen;
  f.dataBaseOffset = 8 + hLen;

  let cap: i32 = 64;
  let entries: ptr<usize> = stdAlloc(cap * 8) as ptr<usize>;
  let count: i32 = 0;
  let posPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let i: i32 = skipWs(buf, 8, 8 + hLen);
  if (i >= 8 + hLen || (buf[i] as i32) != 123) {
    f.entries = entries;
    return f;
  }
  i += 1;
  let end: i32 = 8 + hLen;
  while (i < end) {
    i = skipWs(buf, i, end);
    if (i >= end || (buf[i] as i32) == 125) break;
    if ((buf[i] as i32) != 34) break;
    let keyStart: i32 = i + 1;
    let keyEnd: i32 = parseJsonStrEnd(buf, keyStart, end);
    let keyLen: i32 = keyEnd - keyStart;
    i = skipWs(buf, keyEnd + 1, end);
    if (i < end && (buf[i] as i32) == 58) i += 1;
    i = skipWs(buf, i, end);

    if (sliceEqBytes((buf as usize + (keyStart as usize)) as ptr<u8>, keyLen, "__metadata__" as ptr<u8>, 12)) {
      i = skipJsonValue(buf, i, end);
    } else if (i < end && (buf[i] as i32) == 123) {
      i += 1;
      let dtype: i32 = ST_DTYPE_UNKNOWN;
      let shape: ptr<i32> = stdAlloc(8 * 4) as ptr<i32>;
      let rank: i32 = 0;
      let dataStart: i32 = 0;
      let dataEnd: i32 = 0;
      while (i < end) {
        i = skipWs(buf, i, end);
        if (i >= end || (buf[i] as i32) == 125) { i += 1; break; }
        if ((buf[i] as i32) != 34) break;
        let fkStart: i32 = i + 1;
        let fkEnd: i32 = parseJsonStrEnd(buf, fkStart, end);
        let fkLen: i32 = fkEnd - fkStart;
        i = skipWs(buf, fkEnd + 1, end);
        if (i < end && (buf[i] as i32) == 58) i += 1;
        i = skipWs(buf, i, end);
        let fkPtr: ptr<u8> = (buf as usize + (fkStart as usize)) as ptr<u8>;
        if (sliceEqBytes(fkPtr, fkLen, "dtype" as ptr<u8>, 5) && i < end && (buf[i] as i32) == 34) {
          let dvStart: i32 = i + 1;
          let dvEnd: i32 = parseJsonStrEnd(buf, dvStart, end);
          dtype = parseDtype((buf as usize + (dvStart as usize)) as ptr<u8>, dvEnd - dvStart);
          i = dvEnd + 1;
        } else if (sliceEqBytes(fkPtr, fkLen, "shape" as ptr<u8>, 5) && i < end && (buf[i] as i32) == 91) {
          i += 1;
          while (i < end) {
            i = skipWs(buf, i, end);
            if (i >= end || (buf[i] as i32) == 93) { i += 1; break; }
            posPtr[0] = i;
            let dVal: i32 = parsePosInt(buf, posPtr, end);
            if (rank < 8) { shape[rank] = dVal; rank += 1; }
            i = skipWs(buf, posPtr[0], end);
            if (i < end && (buf[i] as i32) == 44) i += 1;
          }
        } else if (sliceEqBytes(fkPtr, fkLen, "data_offsets" as ptr<u8>, 12) && i < end && (buf[i] as i32) == 91) {
          i += 1;
          posPtr[0] = i;
          dataStart = parsePosInt(buf, posPtr, end);
          i = skipWs(buf, posPtr[0], end);
          if (i < end && (buf[i] as i32) == 44) i += 1;
          posPtr[0] = i;
          dataEnd = parsePosInt(buf, posPtr, end);
          i = skipWs(buf, posPtr[0], end);
          if (i < end && (buf[i] as i32) == 93) i += 1;
        } else {
          i = skipJsonValue(buf, i, end);
        }
        i = skipWs(buf, i, end);
        if (i < end && (buf[i] as i32) == 44) i += 1;
      }
      if (count >= cap) {
        let newCap: i32 = cap * 2;
        let ne: ptr<usize> = stdAlloc(newCap * 8) as ptr<usize>;
        for (let k: i32 = 0; k < count; k += 1) ne[k] = entries[k];
        entries = ne;
        cap = newCap;
      }
      let ep: usize = stdAlloc(sizeof(SafetensorEntry));
      let e: SafetensorEntry = ep as SafetensorEntry;
      e.namePtr = buf as usize + (keyStart as usize);
      e.nameLen = keyLen;
      e.dtype = dtype;
      e.rank = rank;
      e.shape = shape;
      e.dataPtr = (buf as usize + ((f.dataBaseOffset + dataStart) as usize)) as ptr<u8>;
      e.byteLen = dataEnd - dataStart;
      entries[count] = ep;
      count += 1;
    } else {
      i = skipJsonValue(buf, i, end);
    }
    i = skipWs(buf, i, end);
    if (i < end && (buf[i] as i32) == 44) i += 1;
  }
  f.entries = entries;
  f.count = count;
  return f;
}

export function safetensorsFind(f: SafetensorsFile, name: ptr<u8>, nameLen: i32): usize {
  for (let i: i32 = 0; i < f.count; i += 1) {
    let e: SafetensorEntry = f.entries[i] as SafetensorEntry;
    if (sliceEqBytes(e.namePtr as ptr<u8>, e.nameLen, name, nameLen)) return f.entries[i];
  }
  return 0;
}

export function safetensorsLoadFile(pathPtr: usize, pathLen: i32, maxBytes: i32): SafetensorsFile {
  let cap: i32 = maxBytes if maxBytes > 0 else 1048576;
  let buf: ptr<u8> = stdAlloc(cap) as ptr<u8>;
  let n: i32 = stdHostReadFile(pathPtr, pathLen, buf as usize, cap);
  if (n <= 0) return safetensorsParse(buf, 0);
  return safetensorsParse(buf, n);
}
