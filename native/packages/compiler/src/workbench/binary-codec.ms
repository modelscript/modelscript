// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Declarative Binary-to-SoA Codec Engine (LE/BE Scalars, Bitfields, Strings, SoA Arrays, O(1) Window Seeking).
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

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

export class BinaryCodecSchema {
  nFields: i32;
  maxFields: i32;
  endian: i32;
  kind: i32*;
  countOrLen: i32*;
  countFieldIdx: i32*;
  bitShift: i32*;
  bitMask: i32*;
  magicPtr: usize*;
  magicLen: i32*;
  scratch: usize;
}

export class BinaryCodecRecord {
  nFields: i32;
  i64Vals: i64*;
  f64Vals: f64*;
  strPtrs: usize*;
  strLens: i32*;
  arrI32Ptrs: usize*;
  arrF64Ptrs: usize*;
  arrLens: i32*;
  bytesRead: i32;
  ok: bool;
}

export function bcSchemaNew(maxFields: i32, endian: i32): BinaryCodecSchema {
  let cap: i32 = maxFields if maxFields > 0 else 16;
  let s = new BinaryCodecSchema();
  s.nFields = 0;
  s.maxFields = cap;
  s.endian = endian;
  unsafe {
    s.kind = alloc((cap as usize) * 4usize) as i32*;
    s.countOrLen = alloc((cap as usize) * 4usize) as i32*;
    s.countFieldIdx = alloc((cap as usize) * 4usize) as i32*;
    s.bitShift = alloc((cap as usize) * 4usize) as i32*;
    s.bitMask = alloc((cap as usize) * 4usize) as i32*;
    s.magicPtr = alloc((cap as usize) * 8usize) as usize*;
    s.magicLen = alloc((cap as usize) * 4usize) as i32*;
    s.scratch = alloc(16usize);
  }
  return s;
}

function bcPushField(
  s: BinaryCodecSchema,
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
  unsafe {
    s.kind[idx] = k;
    s.countOrLen[idx] = colLen;
    s.countFieldIdx[idx] = cfIdx;
    s.bitShift[idx] = shift;
    s.bitMask[idx] = mask;
    s.magicPtr[idx] = mPtr;
    s.magicLen[idx] = mLen;
  }
  s.nFields = idx + 1;
  return idx;
}

export function bcAddMagic(s: BinaryCodecSchema, ptrMagic: usize, len: i32): i32 {
  return bcPushField(s, BC_MAGIC, len, -1, 0, 0, ptrMagic, len);
}

export function bcAddU8(s: BinaryCodecSchema): i32 {
  return bcPushField(s, BC_U8, 1, -1, 0, 0, 0, 0);
}

export function bcAddU16(s: BinaryCodecSchema): i32 {
  return bcPushField(s, BC_U16, 2, -1, 0, 0, 0, 0);
}

export function bcAddI32(s: BinaryCodecSchema): i32 {
  return bcPushField(s, BC_I32, 4, -1, 0, 0, 0, 0);
}

export function bcAddU32(s: BinaryCodecSchema): i32 {
  return bcPushField(s, BC_U32, 4, -1, 0, 0, 0, 0);
}

export function bcAddF32(s: BinaryCodecSchema): i32 {
  return bcPushField(s, BC_F32, 4, -1, 0, 0, 0, 0);
}

export function bcAddF64(s: BinaryCodecSchema): i32 {
  return bcPushField(s, BC_F64, 8, -1, 0, 0, 0, 0);
}

export function bcAddFixedStr(s: BinaryCodecSchema, byteLen: i32): i32 {
  return bcPushField(s, BC_FIXED_STR, byteLen, -1, 0, 0, 0, 0);
}

export function bcAddBitfieldU32(s: BinaryCodecSchema, shift: i32, mask: i32): i32 {
  return bcPushField(s, BC_BITFIELD_U32, 4, -1, shift, mask, 0, 0);
}

export function bcAddArrayI32(s: BinaryCodecSchema, countFieldIdx: i32): i32 {
  return bcPushField(s, BC_ARRAY_I32, 4, countFieldIdx, 0, 0, 0, 0);
}

export function bcAddArrayF64(s: BinaryCodecSchema, countFieldIdx: i32): i32 {
  return bcPushField(s, BC_ARRAY_F64, 8, countFieldIdx, 0, 0, 0, 0);
}

export function bcRecordNew(s: BinaryCodecSchema): BinaryCodecRecord {
  let nf: i32 = s.nFields;
  let allocN: usize = (nf if nf > 0 else 1) as usize;
  let r = new BinaryCodecRecord();
  r.nFields = nf;
  r.bytesRead = 0;
  r.ok = false;
  unsafe {
    r.i64Vals = alloc(allocN * 8usize) as i64*;
    r.f64Vals = alloc(allocN * 8usize) as f64*;
    r.strPtrs = alloc(allocN * 8usize) as usize*;
    r.strLens = alloc(allocN * 4usize) as i32*;
    r.arrI32Ptrs = alloc(allocN * 8usize) as usize*;
    r.arrF64Ptrs = alloc(allocN * 8usize) as usize*;
    r.arrLens = alloc(allocN * 4usize) as i32*;
    for (let i: i32 = 0; i < nf; i += 1) {
      r.i64Vals[i] = 0i64;
      r.f64Vals[i] = 0.0;
      r.strPtrs[i] = 0;
      r.strLens[i] = 0;
      r.arrI32Ptrs[i] = 0;
      r.arrF64Ptrs[i] = 0;
      r.arrLens[i] = 0;
    }
  }
  return r;
}

function bcReadU16End(p: usize, endian: i32): i32 {
  unsafe {
    let bp = p as u8*;
    let b0: i32 = bp[0] as i32;
    let b1: i32 = bp[1] as i32;
    return ((b0 << 8) | b1) if endian == BC_BE else (b0 | (b1 << 8));
  }
}

function bcReadI32End(p: usize, endian: i32): i32 {
  unsafe {
    let bp = p as u8*;
    let b0: i32 = bp[0] as i32;
    let b1: i32 = bp[1] as i32;
    let b2: i32 = bp[2] as i32;
    let b3: i32 = bp[3] as i32;
    if (endian == BC_BE) return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
    return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
  }
}

function bcReadF32End(p: usize, scratch: usize, endian: i32): f64 {
  unsafe {
    let sp = p as u8*;
    let dp = scratch as u8*;
    for (let k: i32 = 0; k < 4; k += 1) {
      let srcOff: i32 = (3 - k) if endian == BC_BE else k;
      dp[k] = sp[srcOff];
    }
    return (scratch as f32*)[0] as f64;
  }
}

function bcReadF64End(p: usize, scratch: usize, endian: i32): f64 {
  unsafe {
    let sp = p as u8*;
    let dp = scratch as u8*;
    for (let k: i32 = 0; k < 8; k += 1) {
      let srcOff: i32 = (7 - k) if endian == BC_BE else k;
      dp[k] = sp[srcOff];
    }
    return (scratch as f64*)[0];
  }
}

function bcWriteU16End(buf: ByteBuffer, v: i32, endian: i32): void {
  if (endian == BC_BE) {
    buf.writeByte((v >> 8) & 255);
    buf.writeByte(v & 255);
  } else {
    buf.writeByte(v & 255);
    buf.writeByte((v >> 8) & 255);
  }
}

function bcWriteI32End(buf: ByteBuffer, v: i32, endian: i32): void {
  if (endian == BC_BE) {
    buf.writeByte((v >> 24) & 255);
    buf.writeByte((v >> 16) & 255);
    buf.writeByte((v >> 8) & 255);
    buf.writeByte(v & 255);
  } else {
    buf.writeByte(v & 255);
    buf.writeByte((v >> 8) & 255);
    buf.writeByte((v >> 16) & 255);
    buf.writeByte((v >> 24) & 255);
  }
}

function bcWriteF32End(buf: ByteBuffer, v: f64, scratch: usize, endian: i32): void {
  unsafe {
    (scratch as f32*)[0] = v as f32;
    let sp = scratch as u8*;
    for (let k: i32 = 0; k < 4; k += 1) {
      let idx: i32 = (3 - k) if endian == BC_BE else k;
      buf.writeByte(sp[idx] as i32);
    }
  }
}

function bcWriteF64End(buf: ByteBuffer, v: f64, scratch: usize, endian: i32): void {
  unsafe {
    (scratch as f64*)[0] = v;
    let sp = scratch as u8*;
    for (let k: i32 = 0; k < 8; k += 1) {
      let idx: i32 = (7 - k) if endian == BC_BE else k;
      buf.writeByte(sp[idx] as i32);
    }
  }
}

export function bcDecode(
  s: BinaryCodecSchema,
  srcPtr: usize,
  srcLen: i32
): BinaryCodecRecord {
  let r: BinaryCodecRecord = bcRecordNew(s);
  let pos: i32 = 0;
  unsafe {
    let sp = srcPtr as u8*;
    for (let i: i32 = 0; i < s.nFields; i += 1) {
      let k: i32 = s.kind[i];
      if (k == BC_MAGIC) {
        let mLen: i32 = s.magicLen[i];
        if (pos + mLen > srcLen) return r;
        let mp = s.magicPtr[i] as u8*;
        for (let m: i32 = 0; m < mLen; m += 1) {
          if (sp[pos + m] != mp[m]) return r;
        }
        pos += mLen;
      } else if (k == BC_U8) {
        if (pos + 1 > srcLen) return r;
        r.i64Vals[i] = (sp[pos] as i32) as i64;
        pos += 1;
      } else if (k == BC_U16) {
        if (pos + 2 > srcLen) return r;
        r.i64Vals[i] = bcReadU16End(srcPtr + (pos as usize), s.endian) as i64;
        pos += 2;
      } else if (k == BC_I32 || k == BC_U32) {
        if (pos + 4 > srcLen) return r;
        let iv: i32 = bcReadI32End(srcPtr + (pos as usize), s.endian);
        r.i64Vals[i] = ((iv as i64) & (0xffffffff as i64)) if k == BC_U32 else (iv as i64);
        pos += 4;
      } else if (k == BC_BITFIELD_U32) {
        if (pos + 4 > srcLen) return r;
        let raw: i32 = bcReadI32End(srcPtr + (pos as usize), s.endian);
        r.i64Vals[i] = ((raw >> s.bitShift[i]) & s.bitMask[i]) as i64;
        pos += 4;
      } else if (k == BC_F32) {
        if (pos + 4 > srcLen) return r;
        r.f64Vals[i] = bcReadF32End(srcPtr + (pos as usize), s.scratch, s.endian);
        pos += 4;
      } else if (k == BC_F64) {
        if (pos + 8 > srcLen) return r;
        r.f64Vals[i] = bcReadF64End(srcPtr + (pos as usize), s.scratch, s.endian);
        pos += 8;
      } else if (k == BC_FIXED_STR) {
        let slen: i32 = s.countOrLen[i];
        if (pos + slen > srcLen) return r;
        let dst = alloc((slen + 1) as usize) as u8*;
        let actual: i32 = 0;
        for (let c: i32 = 0; c < slen; c += 1) {
          let ch: u8 = sp[pos + c];
          dst[c] = ch;
          if (ch != 0u8 && actual == c) actual = c + 1;
        }
        dst[slen] = 0u8;
        r.strPtrs[i] = dst as usize;
        r.strLens[i] = actual;
        pos += slen;
      } else if (k == BC_ARRAY_I32) {
        let cf: i32 = s.countFieldIdx[i];
        let cnt: i32 = (r.i64Vals[cf] as i32) if (cf >= 0 && cf < i) else s.countOrLen[i];
        if (cnt < 0 || pos + cnt * 4 > srcLen) return r;
        let arr = alloc(((cnt if cnt > 0 else 1) as usize) * 4usize) as i32*;
        for (let j: i32 = 0; j < cnt; j += 1) {
          arr[j] = bcReadI32End(srcPtr + ((pos + j * 4) as usize), s.endian);
        }
        r.arrI32Ptrs[i] = arr as usize;
        r.arrLens[i] = cnt;
        pos += cnt * 4;
      } else if (k == BC_ARRAY_F64) {
        let cf: i32 = s.countFieldIdx[i];
        let cnt: i32 = (r.i64Vals[cf] as i32) if (cf >= 0 && cf < i) else s.countOrLen[i];
        if (cnt < 0 || pos + cnt * 8 > srcLen) return r;
        let arr = alloc(((cnt if cnt > 0 else 1) as usize) * 8usize) as f64*;
        for (let j: i32 = 0; j < cnt; j += 1) {
          arr[j] = bcReadF64End(srcPtr + ((pos + j * 8) as usize), s.scratch, s.endian);
        }
        r.arrF64Ptrs[i] = arr as usize;
        r.arrLens[i] = cnt;
        pos += cnt * 8;
      }
    }
  }
  r.bytesRead = pos;
  r.ok = true;
  return r;
}

export function bcEncode(
  s: BinaryCodecSchema,
  r: BinaryCodecRecord,
  outBuf: ByteBuffer
): bool {
  unsafe {
    for (let i: i32 = 0; i < s.nFields; i += 1) {
      let k: i32 = s.kind[i];
      if (k == BC_MAGIC) {
        let mp = s.magicPtr[i] as u8*;
        let mLen: i32 = s.magicLen[i];
        if ((mp as usize) != 0 && mLen > 0) {
          outBuf.writeBytes(mp, mLen as isize);
        }
      } else if (k == BC_U8) {
        outBuf.writeByte((r.i64Vals[i] as i32) & 255);
      } else if (k == BC_U16) {
        bcWriteU16End(outBuf, r.i64Vals[i] as i32, s.endian);
      } else if (k == BC_I32 || k == BC_U32) {
        bcWriteI32End(outBuf, r.i64Vals[i] as i32, s.endian);
      } else if (k == BC_BITFIELD_U32) {
        let packed: i32 = ((r.i64Vals[i] as i32) & s.bitMask[i]) << s.bitShift[i];
        bcWriteI32End(outBuf, packed, s.endian);
      } else if (k == BC_F32) {
        bcWriteF32End(outBuf, r.f64Vals[i], s.scratch, s.endian);
      } else if (k == BC_F64) {
        bcWriteF64End(outBuf, r.f64Vals[i], s.scratch, s.endian);
      } else if (k == BC_FIXED_STR) {
        let slen: i32 = s.countOrLen[i];
        let sp = r.strPtrs[i] as u8*;
        let rl: i32 = r.strLens[i];
        for (let c: i32 = 0; c < slen; c += 1) {
          let b: i32 = (sp[c] as i32) if ((sp as usize) != 0 && c < rl) else 0;
          outBuf.writeByte(b);
        }
      } else if (k == BC_ARRAY_I32) {
        let cnt: i32 = r.arrLens[i];
        let arr = r.arrI32Ptrs[i] as i32*;
        for (let j: i32 = 0; j < cnt; j += 1) {
          bcWriteI32End(outBuf, arr[j], s.endian);
        }
      } else if (k == BC_ARRAY_F64) {
        let cnt: i32 = r.arrLens[i];
        let arr = r.arrF64Ptrs[i] as f64*;
        for (let j: i32 = 0; j < cnt; j += 1) {
          bcWriteF64End(outBuf, arr[j], s.scratch, s.endian);
        }
      }
    }
  }
  return true;
}

// O(1) fixed-stride byte-offset random-access reader for packed f64 trajectory tables.
export function bcDecodeWindowF64(
  srcPtr: usize,
  srcLen: i32,
  headerBytes: i32,
  nCols: i32,
  startRow: i32,
  rowCount: i32,
  endian: i32,
  outCols: f64*
): i32 {
  if (nCols <= 0 || rowCount <= 0 || startRow < 0) return 0;
  let rowBytes: i32 = nCols * 8;
  let off: i32 = headerBytes + startRow * rowBytes;
  if (off < headerBytes || off >= srcLen) return 0;
  let availRows: i32 = (srcLen - off) / rowBytes;
  let take: i32 = availRows if availRows < rowCount else rowCount;
  unsafe {
    let scratch: usize = alloc(16usize);
    for (let r: i32 = 0; r < take; r += 1) {
      let rowBase: usize = srcPtr + ((off + r * rowBytes) as usize);
      for (let c: i32 = 0; c < nCols; c += 1) {
        outCols[r * nCols + c] = bcReadF64End(rowBase + ((c * 8) as usize), scratch, endian);
      }
    }
  }
  return take;
}
