// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy GGUF v2/v3 binary header & tensor-table parser (L2, zero stage0 deps).

import { stdAlloc, stdHostReadFile } from "../alloc/arena";

export const GGUF_MAGIC_U32: i32 = 0x46554747; // "GGUF" little-endian
export const GGUF_TYPE_F32: i32 = 0;
export const GGUF_TYPE_F16: i32 = 1;
export const GGUF_TYPE_Q4_0: i32 = 2;
export const GGUF_TYPE_Q8_0: i32 = 8;

export struct GgufTensorInfo {
  namePtr: usize;
  nameLen: i32;
  nDims: i32;
  dims: ptr<i32>;
  ggmlType: i32;
  offset: i32;
  dataPtr: ptr<u8>;
}

export struct GgufFile {
  basePtr: ptr<u8>;
  totalLen: i32;
  version: i32;
  tensorCount: i32;
  kvCount: i32;
  alignment: i32;
  dataBaseOffset: i32;
  tensors: ptr<usize>;
}

function readU32LeG(p: ptr<u8>, off: i32): i32 {
  return (p[off] as i32) | ((p[off + 1] as i32) << 8) | ((p[off + 2] as i32) << 16) | ((p[off + 3] as i32) << 24);
}

function readU64LowG(p: ptr<u8>, off: i32): i32 {
  return readU32LeG(p, off);
}

function skipGgufValue(p: ptr<u8>, pos: i32, end: i32, vType: i32): i32 {
  if (vType == 0 || vType == 1 || vType == 7) return pos + 1; // u8, i8, bool
  if (vType == 2 || vType == 3) return pos + 2; // u16, i16
  if (vType == 4 || vType == 5 || vType == 6) return pos + 4; // u32, i32, f32
  if (vType == 10 || vType == 11 || vType == 12) return pos + 8; // u64, i64, f64
  if (vType == 8) {
    if (pos + 8 > end) return end;
    let sLen: i32 = readU64LowG(p, pos);
    return pos + 8 + sLen;
  }
  if (vType == 9) {
    if (pos + 12 > end) return end;
    let elemTy: i32 = readU32LeG(p, pos);
    let cnt: i32 = readU64LowG(p, pos + 4);
    let cur: i32 = pos + 12;
    for (let i: i32 = 0; i < cnt && cur < end; i += 1) {
      cur = skipGgufValue(p, cur, end, elemTy);
    }
    return cur;
  }
  return end;
}

export function ggufParse(buf: ptr<u8>, len: i32): GgufFile {
  let gp: usize = stdAlloc(sizeof(GgufFile));
  let g: GgufFile = gp as GgufFile;
  g.basePtr = buf;
  g.totalLen = len;
  g.version = 0;
  g.tensorCount = 0;
  g.kvCount = 0;
  g.alignment = 32;
  g.dataBaseOffset = 0;
  g.tensors = 0 as ptr<usize>;
  if (len < 24) return g;
  if (readU32LeG(buf, 0) != GGUF_MAGIC_U32) return g;
  let ver: i32 = readU32LeG(buf, 4);
  if (ver != 2 && ver != 3) return g;
  let tCount: i32 = readU64LowG(buf, 8);
  let kvCount: i32 = readU64LowG(buf, 16);
  g.version = ver;
  g.tensorCount = tCount;
  g.kvCount = kvCount;

  let cur: i32 = 24;
  for (let i: i32 = 0; i < kvCount && cur + 12 <= len; i += 1) {
    let kLen: i32 = readU64LowG(buf, cur);
    cur += 8 + kLen;
    if (cur + 4 > len) break;
    let vType: i32 = readU32LeG(buf, cur);
    cur += 4;
    cur = skipGgufValue(buf, cur, len, vType);
  }

  let cap: i32 = tCount if tCount > 0 else 1;
  let tensors: ptr<usize> = stdAlloc(cap * 8) as ptr<usize>;
  for (let i: i32 = 0; i < tCount && cur + 8 <= len; i += 1) {
    let nLen: i32 = readU64LowG(buf, cur);
    let nPtr: usize = buf as usize + ((cur + 8) as usize);
    cur += 8 + nLen;
    if (cur + 4 > len) break;
    let nDims: i32 = readU32LeG(buf, cur);
    cur += 4;
    let dims: ptr<i32> = stdAlloc((nDims if nDims > 0 else 1) * 4) as ptr<i32>;
    for (let d: i32 = 0; d < nDims && cur + 8 <= len; d += 1) {
      dims[d] = readU64LowG(buf, cur);
      cur += 8;
    }
    if (cur + 12 > len) break;
    let ggmlTy: i32 = readU32LeG(buf, cur);
    let off: i32 = readU64LowG(buf, cur + 4);
    cur += 12;

    let tp: usize = stdAlloc(sizeof(GgufTensorInfo));
    let ti: GgufTensorInfo = tp as GgufTensorInfo;
    ti.namePtr = nPtr;
    ti.nameLen = nLen;
    ti.nDims = nDims;
    ti.dims = dims;
    ti.ggmlType = ggmlTy;
    ti.offset = off;
    ti.dataPtr = 0 as ptr<u8>;
    tensors[i] = tp;
  }

  let alignMask: i32 = g.alignment - 1;
  let dataBase: i32 = (cur + alignMask) & ~alignMask;
  g.dataBaseOffset = dataBase;
  for (let i: i32 = 0; i < tCount; i += 1) {
    if (tensors[i] != 0) {
      let ti: GgufTensorInfo = tensors[i] as GgufTensorInfo;
      ti.dataPtr = (buf as usize + ((dataBase + ti.offset) as usize)) as ptr<u8>;
    }
  }
  g.tensors = tensors;
  return g;
}

export function ggufFindTensor(g: GgufFile, name: ptr<u8>, nameLen: i32): usize {
  for (let i: i32 = 0; i < g.tensorCount; i += 1) {
    if (g.tensors[i] == 0) continue;
    let ti: GgufTensorInfo = g.tensors[i] as GgufTensorInfo;
    if (ti.nameLen != nameLen) continue;
    let ok: bool = true;
    let np: ptr<u8> = ti.namePtr as ptr<u8>;
    for (let j: i32 = 0; j < nameLen; j += 1) {
      if (np[j] != name[j]) { ok = false; break; }
    }
    if (ok) return g.tensors[i];
  }
  return 0;
}

export function ggufLoadFile(pathPtr: usize, pathLen: i32, maxBytes: i32): GgufFile {
  let cap: i32 = maxBytes if maxBytes > 0 else 1048576;
  let buf: ptr<u8> = stdAlloc(cap) as ptr<u8>;
  let n: i32 = stdHostReadFile(pathPtr, pathLen, buf as usize, cap);
  if (n <= 0) return ggufParse(buf, 0);
  return ggufParse(buf, n);
}
