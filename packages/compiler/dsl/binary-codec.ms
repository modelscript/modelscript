// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Declarative Binary-to-SoA Codec Engine (LE/BE Scalars, Bitfields, Strings, SoA Arrays, O(1) Window Seeking).

import { stdAlloc } from "../std/alloc/arena";
import { ScratchPool } from "../std/alloc/scratch-pool";
import { stdBufByte } from "../std/text/buf";

export const BC_LE: i32 = 0;
export const BC_BE: i32 = 1;

export const BC_MAGIC: i32 = 0;
export const BC_U8: i32 = 1;
export const BC_U16: i32 = 2;
export const BC_I32: i32 = 3;
export const BC_U32: i32 = 4;
export const BC_F32: i32 = 5;
export const BC_F64: i32 = 6;
export const BC_FIXED_STR: i32 = 7;
export const BC_BITFIELD_U32: i32 = 8;
export const BC_ARRAY_I32: i32 = 9;
export const BC_ARRAY_F64: i32 = 10;

export struct BinaryCodecSchema {
  nFields: i32;
  maxFields: i32;
  endian: i32;
  kind: ptr<i32>;
  countOrLen: ptr<i32>;
  countFieldIdx: ptr<i32>;
  bitShift: ptr<i32>;
  bitMask: ptr<i32>;
  magicPtr: ptr<usize>;
  magicLen: ptr<i32>;
  scratch: usize;
}

export struct BinaryCodecRecord {
  nFields: i32;
  i64Vals: ptr<i64>;
  f64Vals: ptr<f64>;
  strPtrs: ptr<usize>;
  strLens: ptr<i32>;
  arrI32Ptrs: ptr<usize>;
  arrF64Ptrs: ptr<usize>;
  arrLens: ptr<i32>;
  bytesRead: i32;
  ok: bool;
}

export function bcSchemaNew(pool: ptr<ScratchPool>, maxFields: i32, endian: i32): ptr<BinaryCodecSchema> {
  let s: ptr<BinaryCodecSchema> = pool.allocBytes(sizeof(BinaryCodecSchema) as i32) as ptr<BinaryCodecSchema>;
  s.nFields = 0;
  s.maxFields = maxFields;
  s.endian = endian;
  s.kind = pool.allocI32(maxFields);
  s.countOrLen = pool.allocI32(maxFields);
  s.countFieldIdx = pool.allocI32(maxFields);
  s.bitShift = pool.allocI32(maxFields);
  s.bitMask = pool.allocI32(maxFields);
  s.magicPtr = pool.allocBytes(maxFields * 8) as ptr<usize>;
  s.magicLen = pool.allocI32(maxFields);
  s.scratch = pool.allocBytes(16);
  return s;
}

function bcPushField(
  s: ptr<BinaryCodecSchema>,
  k: i32,
  colLen: i32,
  cfIdx: i32,
  shift: i32,
  mask: i32,
  mPtr: usize,
  mLen: i32
): i32 {
  if (s.nFields >= s.maxFields) return -1;
  let idx: i32 = s.nFields;
  s.kind[idx] = k;
  s.countOrLen[idx] = colLen;
  s.countFieldIdx[idx] = cfIdx;
  s.bitShift[idx] = shift;
  s.bitMask[idx] = mask;
  s.magicPtr[idx] = mPtr;
  s.magicLen[idx] = mLen;
  s.nFields = idx + 1;
  return idx;
}

export function bcAddMagic(s: ptr<BinaryCodecSchema>, ptrMagic: usize, len: i32): i32 {
  return bcPushField(s, BC_MAGIC, len, -1, 0, 0, ptrMagic, len);
}

export function bcAddU8(s: ptr<BinaryCodecSchema>): i32 {
  return bcPushField(s, BC_U8, 1, -1, 0, 0, 0, 0);
}

export function bcAddU16(s: ptr<BinaryCodecSchema>): i32 {
  return bcPushField(s, BC_U16, 2, -1, 0, 0, 0, 0);
}

export function bcAddI32(s: ptr<BinaryCodecSchema>): i32 {
  return bcPushField(s, BC_I32, 4, -1, 0, 0, 0, 0);
}

export function bcAddU32(s: ptr<BinaryCodecSchema>): i32 {
  return bcPushField(s, BC_U32, 4, -1, 0, 0, 0, 0);
}

export function bcAddF32(s: ptr<BinaryCodecSchema>): i32 {
  return bcPushField(s, BC_F32, 4, -1, 0, 0, 0, 0);
}

export function bcAddF64(s: ptr<BinaryCodecSchema>): i32 {
  return bcPushField(s, BC_F64, 8, -1, 0, 0, 0, 0);
}

export function bcAddFixedStr(s: ptr<BinaryCodecSchema>, byteLen: i32): i32 {
  return bcPushField(s, BC_FIXED_STR, byteLen, -1, 0, 0, 0, 0);
}

export function bcAddBitfieldU32(s: ptr<BinaryCodecSchema>, shift: i32, mask: i32): i32 {
  return bcPushField(s, BC_BITFIELD_U32, 4, -1, shift, mask, 0, 0);
}

export function bcAddArrayI32(s: ptr<BinaryCodecSchema>, countFieldIdx: i32): i32 {
  return bcPushField(s, BC_ARRAY_I32, 4, countFieldIdx, 0, 0, 0, 0);
}

export function bcAddArrayF64(s: ptr<BinaryCodecSchema>, countFieldIdx: i32): i32 {
  return bcPushField(s, BC_ARRAY_F64, 8, countFieldIdx, 0, 0, 0, 0);
}

export function bcRecordNew(pool: ptr<ScratchPool>, s: ptr<BinaryCodecSchema>): ptr<BinaryCodecRecord> {
  let nf: i32 = s.nFields;
  let r: ptr<BinaryCodecRecord> = pool.allocBytes(sizeof(BinaryCodecRecord) as i32) as ptr<BinaryCodecRecord>;
  r.nFields = nf;
  r.i64Vals = pool.allocBytes(nf * 8) as ptr<i64>;
  r.f64Vals = pool.allocF64(nf);
  r.strPtrs = pool.allocBytes(nf * 8) as ptr<usize>;
  r.strLens = pool.allocI32(nf);
  r.arrI32Ptrs = pool.allocBytes(nf * 8) as ptr<usize>;
  r.arrF64Ptrs = pool.allocBytes(nf * 8) as ptr<usize>;
  r.arrLens = pool.allocI32(nf);
  r.bytesRead = 0;
  r.ok = false;
  for (let i: i32 = 0; i < nf; i += 1) {
    r.i64Vals[i] = 0i64;
    r.f64Vals[i] = 0.0;
    r.strPtrs[i] = 0;
    r.strLens[i] = 0;
    r.arrI32Ptrs[i] = 0;
    r.arrF64Ptrs[i] = 0;
    r.arrLens[i] = 0;
  }
  return r;
}

function readU16End(p: usize, endian: i32): i32 {
  let b0: i32 = load<u8>(p) as i32;
  let b1: i32 = load<u8>(p + 1) as i32;
  return ((b0 << 8) | b1) if endian == BC_BE else (b0 | (b1 << 8));
}

function readI32End(p: usize, endian: i32): i32 {
  let b0: i32 = load<u8>(p) as i32;
  let b1: i32 = load<u8>(p + 1) as i32;
  let b2: i32 = load<u8>(p + 2) as i32;
  let b3: i32 = load<u8>(p + 3) as i32;
  if (endian == BC_BE) return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
  return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
}

function readF32End(p: usize, scratch: usize, endian: i32): f64 {
  for (let k: i32 = 0; k < 4; k += 1) {
    let srcOff: i32 = (3 - k) if endian == BC_BE else k;
    store<u8>(scratch + (k as usize), load<u8>(p + (srcOff as usize)));
  }
  let fp: ptr<f32> = scratch as ptr<f32>;
  return fp[0] as f64;
}

function readF64End(p: usize, scratch: usize, endian: i32): f64 {
  for (let k: i32 = 0; k < 8; k += 1) {
    let srcOff: i32 = (7 - k) if endian == BC_BE else k;
    store<u8>(scratch + (k as usize), load<u8>(p + (srcOff as usize)));
  }
  let fp: ptr<f64> = scratch as ptr<f64>;
  return fp[0];
}

function writeU16End(buf: usize, v: i32, endian: i32): void {
  if (endian == BC_BE) {
    stdBufByte(buf, (v >> 8) & 255);
    stdBufByte(buf, v & 255);
  } else {
    stdBufByte(buf, v & 255);
    stdBufByte(buf, (v >> 8) & 255);
  }
}

function writeI32End(buf: usize, v: i32, endian: i32): void {
  if (endian == BC_BE) {
    stdBufByte(buf, (v >> 24) & 255);
    stdBufByte(buf, (v >> 16) & 255);
    stdBufByte(buf, (v >> 8) & 255);
    stdBufByte(buf, v & 255);
  } else {
    stdBufByte(buf, v & 255);
    stdBufByte(buf, (v >> 8) & 255);
    stdBufByte(buf, (v >> 16) & 255);
    stdBufByte(buf, (v >> 24) & 255);
  }
}

function writeF32End(buf: usize, v: f64, scratch: usize, endian: i32): void {
  let fp: ptr<f32> = scratch as ptr<f32>;
  fp[0] = v as f32;
  for (let k: i32 = 0; k < 4; k += 1) {
    let idx: i32 = (3 - k) if endian == BC_BE else k;
    stdBufByte(buf, load<u8>(scratch + (idx as usize)) as i32);
  }
}

function writeF64End(buf: usize, v: f64, scratch: usize, endian: i32): void {
  let fp: ptr<f64> = scratch as ptr<f64>;
  fp[0] = v;
  for (let k: i32 = 0; k < 8; k += 1) {
    let idx: i32 = (7 - k) if endian == BC_BE else k;
    stdBufByte(buf, load<u8>(scratch + (idx as usize)) as i32);
  }
}

export function bcDecode(pool: ptr<ScratchPool>, s: ptr<BinaryCodecSchema>, srcPtr: usize, srcLen: i32): ptr<BinaryCodecRecord> {
  let r: ptr<BinaryCodecRecord> = bcRecordNew(pool, s);
  let pos: i32 = 0;
  for (let i: i32 = 0; i < s.nFields; i += 1) {
    let k: i32 = s.kind[i];
    if (k == BC_MAGIC) {
      let mLen: i32 = s.magicLen[i];
      if (pos + mLen > srcLen) return r;
      let mPtr: usize = s.magicPtr[i];
      for (let m: i32 = 0; m < mLen; m += 1) {
        if (load<u8>(srcPtr + ((pos + m) as usize)) != load<u8>(mPtr + (m as usize))) return r;
      }
      pos += mLen;
    } else if (k == BC_U8) {
      if (pos + 1 > srcLen) return r;
      r.i64Vals[i] = (load<u8>(srcPtr + (pos as usize)) as i32) as i64;
      pos += 1;
    } else if (k == BC_U16) {
      if (pos + 2 > srcLen) return r;
      r.i64Vals[i] = readU16End(srcPtr + (pos as usize), s.endian) as i64;
      pos += 2;
    } else if (k == BC_I32 || k == BC_U32) {
      if (pos + 4 > srcLen) return r;
      let iv: i32 = readI32End(srcPtr + (pos as usize), s.endian);
      r.i64Vals[i] = ((iv as i64) & (0xffffffff as i64)) if k == BC_U32 else (iv as i64);
      pos += 4;
    } else if (k == BC_BITFIELD_U32) {
      if (pos + 4 > srcLen) return r;
      let raw: i32 = readI32End(srcPtr + (pos as usize), s.endian);
      let masked: i32 = (raw >> s.bitShift[i]) & s.bitMask[i];
      r.i64Vals[i] = masked as i64;
      pos += 4;
    } else if (k == BC_F32) {
      if (pos + 4 > srcLen) return r;
      r.f64Vals[i] = readF32End(srcPtr + (pos as usize), s.scratch, s.endian);
      pos += 4;
    } else if (k == BC_F64) {
      if (pos + 8 > srcLen) return r;
      r.f64Vals[i] = readF64End(srcPtr + (pos as usize), s.scratch, s.endian);
      pos += 8;
    } else if (k == BC_FIXED_STR) {
      let slen: i32 = s.countOrLen[i];
      if (pos + slen > srcLen) return r;
      let dst: usize = pool.allocBytes(slen + 1);
      let actual: i32 = 0;
      for (let c: i32 = 0; c < slen; c += 1) {
        let ch: u8 = load<u8>(srcPtr + ((pos + c) as usize));
        store<u8>(dst + (c as usize), ch);
        if (ch != (0u8) && actual == c) actual = c + 1;
      }
      store<u8>(dst + (slen as usize), 0u8);
      r.strPtrs[i] = dst;
      r.strLens[i] = actual;
      pos += slen;
    } else if (k == BC_ARRAY_I32) {
      let cf: i32 = s.countFieldIdx[i];
      let cnt: i32 = (r.i64Vals[cf] as i32) if (cf >= 0 && cf < i) else s.countOrLen[i];
      if (cnt < 0 || pos + cnt * 4 > srcLen) return r;
      let arr: ptr<i32> = pool.allocI32(cnt if cnt > 0 else 1);
      for (let j: i32 = 0; j < cnt; j += 1) {
        arr[j] = readI32End(srcPtr + ((pos + j * 4) as usize), s.endian);
      }
      r.arrI32Ptrs[i] = arr as usize;
      r.arrLens[i] = cnt;
      pos += cnt * 4;
    } else if (k == BC_ARRAY_F64) {
      let cf: i32 = s.countFieldIdx[i];
      let cnt: i32 = (r.i64Vals[cf] as i32) if (cf >= 0 && cf < i) else s.countOrLen[i];
      if (cnt < 0 || pos + cnt * 8 > srcLen) return r;
      let arr: ptr<f64> = pool.allocF64(cnt if cnt > 0 else 1);
      for (let j: i32 = 0; j < cnt; j += 1) {
        arr[j] = readF64End(srcPtr + ((pos + j * 8) as usize), s.scratch, s.endian);
      }
      r.arrF64Ptrs[i] = arr as usize;
      r.arrLens[i] = cnt;
      pos += cnt * 8;
    }
  }
  r.bytesRead = pos;
  r.ok = true;
  return r;
}

export function bcEncode(s: ptr<BinaryCodecSchema>, r: ptr<BinaryCodecRecord>, outBuf: usize): bool {
  for (let i: i32 = 0; i < s.nFields; i += 1) {
    let k: i32 = s.kind[i];
    if (k == BC_MAGIC) {
      let mPtr: usize = s.magicPtr[i];
      let mLen: i32 = s.magicLen[i];
      for (let m: i32 = 0; m < mLen; m += 1) stdBufByte(outBuf, load<u8>(mPtr + (m as usize)) as i32);
    } else if (k == BC_U8) {
      stdBufByte(outBuf, (r.i64Vals[i] as i32) & 255);
    } else if (k == BC_U16) {
      writeU16End(outBuf, r.i64Vals[i] as i32, s.endian);
    } else if (k == BC_I32 || k == BC_U32) {
      writeI32End(outBuf, r.i64Vals[i] as i32, s.endian);
    } else if (k == BC_BITFIELD_U32) {
      let packed: i32 = ((r.i64Vals[i] as i32) & s.bitMask[i]) << s.bitShift[i];
      writeI32End(outBuf, packed, s.endian);
    } else if (k == BC_F32) {
      writeF32End(outBuf, r.f64Vals[i], s.scratch, s.endian);
    } else if (k == BC_F64) {
      writeF64End(outBuf, r.f64Vals[i], s.scratch, s.endian);
    } else if (k == BC_FIXED_STR) {
      let slen: i32 = s.countOrLen[i];
      let sp: usize = r.strPtrs[i];
      let rl: i32 = r.strLens[i];
      for (let c: i32 = 0; c < slen; c += 1) {
        let b: i32 = (load<u8>(sp + (c as usize)) as i32) if (sp != 0 && c < rl) else 0;
        stdBufByte(outBuf, b);
      }
    } else if (k == BC_ARRAY_I32) {
      let cnt: i32 = r.arrLens[i];
      let arr: ptr<i32> = r.arrI32Ptrs[i] as ptr<i32>;
      for (let j: i32 = 0; j < cnt; j += 1) writeI32End(outBuf, arr[j], s.endian);
    } else if (k == BC_ARRAY_F64) {
      let cnt: i32 = r.arrLens[i];
      let arr: ptr<f64> = r.arrF64Ptrs[i] as ptr<f64>;
      for (let j: i32 = 0; j < cnt; j += 1) writeF64End(outBuf, arr[j], s.scratch, s.endian);
    }
  }
  return true;
}

// O(1) fixed-stride byte-offset random-access reader for packed f64 trajectory tables (.out / .psout).
export function bcDecodeWindowF64(
  srcPtr: usize,
  srcLen: i32,
  headerBytes: i32,
  nCols: i32,
  startRow: i32,
  rowCount: i32,
  endian: i32,
  outCols: ptr<f64>
): i32 {
  if (nCols <= 0 || rowCount <= 0 || startRow < 0) return 0;
  let rowBytes: i32 = nCols * 8;
  let off: i32 = headerBytes + startRow * rowBytes;
  if (off < headerBytes || off >= srcLen) return 0;
  let availRows: i32 = (srcLen - off) / rowBytes;
  let take: i32 = availRows if availRows < rowCount else rowCount;
  let scratch: usize = stdAlloc(16);
  for (let r: i32 = 0; r < take; r += 1) {
    let rowBase: usize = srcPtr + ((off + r * rowBytes) as usize);
    for (let c: i32 = 0; c < nCols; c += 1) {
      outCols[r * nCols + c] = readF64End(rowBase + ((c * 8) as usize), scratch, endian);
    }
  }
  return take;
}
