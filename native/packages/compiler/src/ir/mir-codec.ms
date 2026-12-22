// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact lossless binary MIR serializer/deserializer (MIRB2).
// Adds per-function body hashes and byte-offset/length index table for O(1) selective decode.
// Zero generics, Stage-0 compatible, bounds-checked & overflow-safe decoding.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "./mir";

export const MIRB_MAGIC: i32 = 0x4252494d;   // "MIRB" little-endian
export const MIRB_VERSION: i32 = 2;
export const MIRB_HEADER_BYTES: i32 = 20;    // magic(4) + version(4) + flags(4) + payloadLen(4) + checksum(4)
export const MIRB_FN_MAGIC: i32 = 0x4e46494d; // "MIFN" little-endian
export const MIRB_FLAG_HAS_FN_INDEX: i32 = 1;

const FN_FLAG_INST_LOCS: i32 = 1;
const FN_FLAG_VAL_META: i32 = 2;
const FN_FLAG_VERIFY_META: i32 = 4;
const FN_FLAG_UNCERT_META: i32 = 8;

function fnv1a32(data: usize, len: i32): i32 {
  unsafe { let raw = data as u8*;
  let h: u32 = 0x811c9dc5 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (raw[i] as u32);
    h = h * (0x01000193 as u32);
  }
  return h as i32; }
}

function writeI32(buf: ByteBuffer, v: i32): void {
  buf.writeU32(v);
}

function writeI64(buf: ByteBuffer, v: i64): void {
  let lo = (v & (0xffffffff as i64)) as i32;
  let hi = ((v >> (32 as i64)) & (0xffffffff as i64)) as i32;
  buf.writeU32(lo);
  buf.writeU32(hi);
}

function patchU32At(buf: ByteBuffer, offset: isize, v: i32): void {
  unsafe { buf.data[offset] = (v & 255) as u8;
  buf.data[offset + 1] = ((v >> 8) & 255) as u8;
  buf.data[offset + 2] = ((v >> 16) & 255) as u8;
  buf.data[offset + 3] = ((v >> 24) & 255) as u8; }
}

function writeBytesBlob(buf: ByteBuffer, ptr: usize, len: i32): void {
  let n = len if (len > 0 && ptr != 0) else 0;
  writeI32(buf, n);
  if (n > 0) {
    unsafe { buf.writeBytes(ptr as u8*, n as isize); }
  }
}

function writeU8Array(buf: ByteBuffer, ptr: u8*, count: i32): void {
  if (count <= 0) return;
  buf.writeBytes(ptr, count as isize);
}

function writeU16Array(buf: ByteBuffer, ptr: u16*, count: i32): void {
  if (count <= 0) return;
  unsafe { buf.writeBytes(ptr as u8*, (count as isize) * 2); }
}

function writeI32Array(buf: ByteBuffer, ptr: i32*, count: i32): void {
  if (count <= 0) return;
  unsafe { buf.writeBytes(ptr as u8*, (count as isize) * 4); }
}

function writeI64Array(buf: ByteBuffer, ptr: i64*, count: i32): void {
  if (count <= 0) return;
  unsafe { buf.writeBytes(ptr as u8*, (count as isize) * 8); }
}

function setErr(errOut: ByteBuffer?, msg: u8*): void {
  if (errOut != null) {
    let eo = errOut;
    eo.writeString("mir-codec: " as u8*);
    eo.writeString(msg);
    eo.writeByte(10);
  }
}

class MirBinReader {
  data: u8*;
  pos: i32;
  limit: i32;
  errOut: ByteBuffer?;
  failed: i32;

  constructor(ptr: usize, startPos: i32, limit: i32, errOut: ByteBuffer?) {
    unsafe { this.data = ptr as u8*; }
    this.pos = startPos;
    this.limit = limit;
    this.errOut = errOut;
    this.failed = 0;
  }

  fail(msg: u8*): void {
    if (this.failed == 0) {
      this.failed = 1;
      setErr(this.errOut, msg);
    }
  }

  remaining(): i32 {
    return this.limit - this.pos;
  }

  readU8(): i32 {
    if (this.failed != 0 || this.pos >= this.limit) {
      this.fail("unexpected EOF reading u8" as u8*);
      return 0;
    }
    unsafe { let v = this.data[this.pos] as i32;
    this.pos += 1;
    return v; }
  }

  readI32(): i32 {
    if (this.failed != 0 || this.limit - this.pos < 4) {
      this.fail("unexpected EOF reading i32" as u8*);
      return 0;
    }
    let p = this.pos;
    unsafe { let b0 = this.data[p] as i32;
    let b1 = this.data[p + 1] as i32;
    let b2 = this.data[p + 2] as i32;
    let b3 = this.data[p + 3] as i32;
    this.pos = p + 4;
    return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24); }
  }

  readI64(): i64 {
    let lo = (this.readI32() as u32) as u64;
    let hi = (this.readI32() as u32) as u64;
    return (lo | (hi << (32 as u64))) as i64;
  }

  readCount(msg: u8*): i32 {
    let n = this.readI32();
    if (this.failed != 0) return 0;
    if (n < 0) {
      this.fail(msg);
      return 0;
    }
    return n;
  }

  readBytesAlloc(outLen: i32*): usize {
    let n = this.readI32();
    if (this.failed != 0) {
      unsafe { outLen[0] = 0; }
      return 0;
    }
    if (n < 0 || n > this.limit - this.pos) {
      this.fail("truncated byte blob" as u8*);
      unsafe { outLen[0] = 0; }
      return 0;
    }
    unsafe { outLen[0] = n; }
    if (n == 0) return 0;
    let dst = alloc(n as usize);
    copyBytes(dst, (this.data as usize) + (this.pos as usize), n as usize);
    this.pos += n;
    return dst;
  }

  readU8Array(count: i32): u8* {
    if (count <= 0) return 0 as u8*;
    if (this.failed != 0 || count > this.limit - this.pos) {
      this.fail("truncated u8 array" as u8*);
      return 0 as u8*;
    }
    let bytes = count as usize;
    let dst = alloc(bytes);
    copyBytes(dst, (this.data as usize) + (this.pos as usize), bytes);
    this.pos += count;
    unsafe { return dst as u8*; }
  }

  readU16Array(count: i32): u16* {
    if (count <= 0) return 0 as u16*;
    if (this.failed != 0 || count > (this.limit - this.pos) / 2) {
      this.fail("truncated u16 array" as u8*);
      return 0 as u16*;
    }
    let bytes = (count as usize) * 2;
    let dst = alloc(bytes);
    copyBytes(dst, (this.data as usize) + (this.pos as usize), bytes);
    this.pos += count * 2;
    unsafe { return dst as u16*; }
  }

  readI32Array(count: i32): i32* {
    if (count <= 0) return 0 as i32*;
    if (this.failed != 0 || count > (this.limit - this.pos) / 4) {
      this.fail("truncated i32 array" as u8*);
      return 0 as i32*;
    }
    let bytes = (count as usize) * 4;
    let dst = alloc(bytes);
    copyBytes(dst, (this.data as usize) + (this.pos as usize), bytes);
    this.pos += count * 4;
    unsafe { return dst as i32*; }
  }

  readI64Array(count: i32): i64* {
    if (count <= 0) return 0 as i64*;
    if (this.failed != 0 || count > (this.limit - this.pos) / 8) {
      this.fail("truncated i64 array" as u8*);
      return 0 as i64*;
    }
    let bytes = (count as usize) * 8;
    let dst = alloc(bytes);
    copyBytes(dst, (this.data as usize) + (this.pos as usize), bytes);
    this.pos += count * 8;
    unsafe { return dst as i64*; }
  }
}

export function encodeMirFunc(buf: ByteBuffer, _mod: MirModule, fn: MirFunc): void {
  writeI32(buf, MIRB_FN_MAGIC);
  let lenPatchOff = buf.len;
  writeI32(buf, 0);
  let bodyStart = buf.len;

  // Header
  writeBytesBlob(buf, fn.namePtr, fn.nameLen);
  writeI32(buf, fn.sigTy);
  writeI32(buf, fn.retTy);
  writeI32(buf, fn.linkage);
  writeI32(buf, fn.cc);
  writeI32(buf, fn.effectMask);
  writeI32(buf, fn.rootRegion);
  writeI32(buf, fn.paramValStart);
  writeI32(buf, fn.paramCount);
  writeBytesBlob(buf, fn.canonicalSha256.data as usize, fn.canonicalSha256.len as i32);
  writeBytesBlob(buf, fn.impModPtr, fn.impModLen);
  writeBytesBlob(buf, fn.impSymPtr, fn.impSymLen);
  writeI32(buf, fn.wgSizeX);
  writeI32(buf, fn.wgSizeY);
  writeI32(buf, fn.wgSizeZ);

  let flags = 0;
  if (fn.hasInstLocs != 0) flags = flags | FN_FLAG_INST_LOCS;
  if (fn.hasValMeta != 0) flags = flags | FN_FLAG_VAL_META;
  if (fn.hasVerifyMeta != 0) flags = flags | FN_FLAG_VERIFY_META;
  if (fn.hasUncertMeta != 0) flags = flags | FN_FLAG_UNCERT_META;
  writeI32(buf, flags);

  // Regions
  let rc = fn.regCount;
  writeI32(buf, rc);
  if (rc > 0) {
    writeI32Array(buf, fn.regKind, rc);
    writeI32Array(buf, fn.regParent, rc);
    writeI32Array(buf, fn.regFirstBlock, rc);
    writeI32Array(buf, fn.regBlockCount, rc);
    writeI32Array(buf, fn.regMetaIdx, rc);
    writeI32Array(buf, fn.regEffectMask, rc);
    writeI32Array(buf, fn.regUniformity, rc);
    writeI32Array(buf, fn.regDialectId, rc);
  }

  // Blocks
  let bc = fn.blkCount;
  writeI32(buf, bc);
  if (bc > 0) {
    writeI32Array(buf, fn.blkRegionId, bc);
    writeI32Array(buf, fn.blkFirstInst, bc);
    writeI32Array(buf, fn.blkLastInst, bc);
    writeI32Array(buf, fn.blkInstCount, bc);
    writeI32Array(buf, fn.blkParamStart, bc);
    writeI32Array(buf, fn.blkParamCount, bc);
    writeI32Array(buf, fn.blkTermOp, bc);
    writeI32Array(buf, fn.blkCondVal, bc);
    writeI32Array(buf, fn.blkRetVal, bc);
    writeI32Array(buf, fn.blkSucc0, bc);
    writeI32Array(buf, fn.blkSucc1, bc);
    writeI32Array(buf, fn.blkArg0Start, bc);
    writeI32Array(buf, fn.blkArg0Count, bc);
    writeI32Array(buf, fn.blkArg1Start, bc);
    writeI32Array(buf, fn.blkArg1Count, bc);
    writeI32Array(buf, fn.blkSwitchStart, bc);
    writeI32Array(buf, fn.blkSwitchCount, bc);
  }

  // Instructions
  let ic = fn.instCount;
  writeI32(buf, ic);
  if (ic > 0) {
    writeU16Array(buf, fn.instOp, ic);
    writeU16Array(buf, fn.instFlags, ic);
    writeI32Array(buf, fn.instTy, ic);
    writeI32Array(buf, fn.instDstVal, ic);
    writeI32Array(buf, fn.instArgStart, ic);
    writeU16Array(buf, fn.instArgCount, ic);
    writeI32Array(buf, fn.instExtra, ic);
    writeI64Array(buf, fn.instImm64, ic);
    writeI32Array(buf, fn.instBlockId, ic);
    writeI32Array(buf, fn.instPrev, ic);
    writeI32Array(buf, fn.instNext, ic);
    if (fn.hasInstLocs != 0) {
      if (fn.instLocCap >= ic) {
        writeI32Array(buf, fn.instLocId, ic);
      } else {
        for (let i: i32 = 0; i < ic; i += 1) writeI32(buf, fn.getInstLocId(i));
      }
    }
  }

  // Arg pool
  let ac = fn.argCount;
  writeI32(buf, ac);
  if (ac > 0) {
    writeI32Array(buf, fn.argPool, ac);
  }

  // Switch cases
  let sc = fn.switchCount;
  writeI32(buf, sc);
  if (sc > 0) {
    writeI64Array(buf, fn.switchVals, sc);
    writeI32Array(buf, fn.switchTargets, sc);
  }

  // Values & lazy metadata
  let vc = fn.valCount;
  writeI32(buf, vc);
  if (vc > 0) {
    writeI32Array(buf, fn.valTy, vc);
    writeI32Array(buf, fn.valDefInst, vc);
    writeI32Array(buf, fn.valDefBlock, vc);
    writeU8Array(buf, fn.valIsParam, vc);
    if (fn.hasValMeta != 0) {
      if (fn.valMetaCap >= vc) {
        writeI32Array(buf, fn.valAliasRegion, vc);
        writeU8Array(buf, fn.valAddrSpace, vc);
        writeU8Array(buf, fn.valUniformity, vc);
        writeU8Array(buf, fn.valSecLabel, vc);
        writeI32Array(buf, fn.valFlags, vc);
      } else {
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.getValAliasRegion(i));
        for (let i: i32 = 0; i < vc; i += 1) buf.writeByte(fn.getValAddrSpace(i) as i32);
        for (let i: i32 = 0; i < vc; i += 1) buf.writeByte(fn.getValUniformity(i) as i32);
        for (let i: i32 = 0; i < vc; i += 1) buf.writeByte(fn.getValSecLabel(i) as i32);
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.getValFlags(i));
      }
    }
    if (fn.hasVerifyMeta != 0) {
      if (fn.vmCap >= vc) {
        writeI32Array(buf, fn.vmUnitDimId, vc);
        writeI32Array(buf, fn.vmIntervalId, vc);
        writeI32Array(buf, fn.vmZonoId, vc);
        writeI32Array(buf, fn.vmDistId, vc);
        writeI32Array(buf, fn.vmCertId, vc);
        writeI32Array(buf, fn.vmGhostPredId, vc);
      } else {
        let cap = fn.vmCap;
        unsafe { for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.vmUnitDimId[i] if i < cap else 0);
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.vmIntervalId[i] if i < cap else 0);
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.vmZonoId[i] if i < cap else 0);
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.vmDistId[i] if i < cap else 0);
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.vmCertId[i] if i < cap else 0);
        for (let i: i32 = 0; i < vc; i += 1) writeI32(buf, fn.vmGhostPredId[i] if i < cap else 0); }
      }
    }
    if (fn.hasUncertMeta != 0) {
      if (fn.umCap >= vc) {
        writeI64Array(buf, fn.umLoBits, vc);
        writeI64Array(buf, fn.umHiBits, vc);
        writeU8Array(buf, fn.umDistKind, vc);
      } else {
        let cap = fn.umCap;
        unsafe { for (let i: i32 = 0; i < vc; i += 1) writeI64(buf, fn.umLoBits[i] if i < cap else (0 as i64));
        for (let i: i32 = 0; i < vc; i += 1) writeI64(buf, fn.umHiBits[i] if i < cap else (0 as i64));
        for (let i: i32 = 0; i < vc; i += 1) buf.writeByte((fn.umDistKind[i] as i32) if i < cap else 0); }
      }
    }
  }

  let bodyLen = (buf.len - bodyStart) as i32;
  patchU32At(buf, lenPatchOff, bodyLen);
}

export function decodeMirFunc(
  data: usize,
  len: i32,
  posOut: i32*,
  _mod: MirModule,
  fnId: i32,
  errOut: ByteBuffer?
): MirFunc? {
  if (data == 0 || len < 0) {
    setErr(errOut, "null or negative buffer" as u8*);
    return null;
  }
  unsafe { let startPos = posOut[0] if (posOut as usize) != 0 else 0;
  if (startPos < 0 || startPos > len) {
    setErr(errOut, "invalid function start offset" as u8*);
    return null;
  }
  let hdr = new MirBinReader(data, startPos, len, errOut);
  let magic = hdr.readI32();
  let bodyLen = hdr.readI32();
  if (hdr.failed != 0) return null;
  if (magic != MIRB_FN_MAGIC) {
    setErr(errOut, "bad function magic" as u8*);
    return null;
  }
  if (bodyLen < 0 || bodyLen > len - hdr.pos) {
    setErr(errOut, "truncated function payload" as u8*);
    return null;
  }
  let bodyEnd = hdr.pos + bodyLen;
  let r = new MirBinReader(data, hdr.pos, bodyEnd, errOut);
  let tmpLenPtr = alloc(4) as i32*;

  let namePtr = r.readBytesAlloc(tmpLenPtr);
  let nameLen = tmpLenPtr[0];
  let sigTy = r.readI32();
  let retTy = r.readI32();
  let linkage = r.readI32();
  let cc = r.readI32();
  let effectMask = r.readI32();
  let rootRegion = r.readI32();
  let paramValStart = r.readI32();
  let paramCount = r.readI32();
  let shaPtr = r.readBytesAlloc(tmpLenPtr);
  let shaLen = tmpLenPtr[0];
  let impModPtr = r.readBytesAlloc(tmpLenPtr);
  let impModLen = tmpLenPtr[0];
  let impSymPtr = r.readBytesAlloc(tmpLenPtr);
  let impSymLen = tmpLenPtr[0];
  let wgX = r.readI32();
  let wgY = r.readI32();
  let wgZ = r.readI32();
  let flags = r.readI32();
  if (r.failed != 0) return null;

  let fn = new MirFunc(fnId, namePtr, nameLen, sigTy, retTy, linkage, cc, effectMask);
  fn.rootRegion = rootRegion;
  fn.paramValStart = paramValStart;
  fn.paramCount = paramCount;
  if (shaLen > 0) {
    fn.canonicalSha256 = String.new(shaPtr, shaLen as isize);
  }
  fn.impModPtr = impModPtr;
  fn.impModLen = impModLen;
  fn.impSymPtr = impSymPtr;
  fn.impSymLen = impSymLen;
  fn.wgSizeX = wgX;
  fn.wgSizeY = wgY;
  fn.wgSizeZ = wgZ;

  let flagInstLocs = (flags & FN_FLAG_INST_LOCS) != 0;
  let flagValMeta = (flags & FN_FLAG_VAL_META) != 0;
  let flagVerifyMeta = (flags & FN_FLAG_VERIFY_META) != 0;
  let flagUncertMeta = (flags & FN_FLAG_UNCERT_META) != 0;

  // Regions
  let rc = r.readCount("negative regCount" as u8*);
  fn.regCount = rc;
  fn.regCap = rc;
  if (rc > 0) {
    fn.regKind = r.readI32Array(rc);
    fn.regParent = r.readI32Array(rc);
    fn.regFirstBlock = r.readI32Array(rc);
    fn.regBlockCount = r.readI32Array(rc);
    fn.regMetaIdx = r.readI32Array(rc);
    fn.regEffectMask = r.readI32Array(rc);
    fn.regUniformity = r.readI32Array(rc);
    fn.regDialectId = r.readI32Array(rc);
  }
  if (r.failed != 0) return null;

  // Blocks
  let bc = r.readCount("negative blkCount" as u8*);
  fn.blkCount = bc;
  fn.blkCap = bc;
  if (bc > 0) {
    fn.blkRegionId = r.readI32Array(bc);
    fn.blkFirstInst = r.readI32Array(bc);
    fn.blkLastInst = r.readI32Array(bc);
    fn.blkInstCount = r.readI32Array(bc);
    fn.blkParamStart = r.readI32Array(bc);
    fn.blkParamCount = r.readI32Array(bc);
    fn.blkTermOp = r.readI32Array(bc);
    fn.blkCondVal = r.readI32Array(bc);
    fn.blkRetVal = r.readI32Array(bc);
    fn.blkSucc0 = r.readI32Array(bc);
    fn.blkSucc1 = r.readI32Array(bc);
    fn.blkArg0Start = r.readI32Array(bc);
    fn.blkArg0Count = r.readI32Array(bc);
    fn.blkArg1Start = r.readI32Array(bc);
    fn.blkArg1Count = r.readI32Array(bc);
    fn.blkSwitchStart = r.readI32Array(bc);
    fn.blkSwitchCount = r.readI32Array(bc);
  }
  if (r.failed != 0) return null;

  // Instructions
  let ic = r.readCount("negative instCount" as u8*);
  fn.instCount = ic;
  fn.instCap = ic;
  if (ic > 0) {
    fn.instOp = r.readU16Array(ic);
    fn.instFlags = r.readU16Array(ic);
    fn.instTy = r.readI32Array(ic);
    fn.instDstVal = r.readI32Array(ic);
    fn.instArgStart = r.readI32Array(ic);
    fn.instArgCount = r.readU16Array(ic);
    fn.instExtra = r.readI32Array(ic);
    fn.instImm64 = r.readI64Array(ic);
    fn.instBlockId = r.readI32Array(ic);
    fn.instPrev = r.readI32Array(ic);
    fn.instNext = r.readI32Array(ic);
    if (flagInstLocs) {
      fn.instLocId = r.readI32Array(ic);
      fn.instLocCap = ic;
      fn.hasInstLocs = 1;
    }
  } else if (flagInstLocs) {
    fn.hasInstLocs = 1;
  }
  if (r.failed != 0) return null;

  // Arg pool
  let ac = r.readCount("negative argCount" as u8*);
  fn.argCount = ac;
  fn.argCap = ac;
  if (ac > 0) {
    fn.argPool = r.readI32Array(ac);
  }
  if (r.failed != 0) return null;

  // Switch cases
  let sc = r.readCount("negative switchCount" as u8*);
  fn.switchCount = sc;
  fn.switchCap = sc;
  if (sc > 0) {
    fn.switchVals = r.readI64Array(sc);
    fn.switchTargets = r.readI32Array(sc);
  }
  if (r.failed != 0) return null;

  // Values & lazy metadata
  let vc = r.readCount("negative valCount" as u8*);
  fn.valCount = vc;
  fn.valCap = vc;
  if (vc > 0) {
    fn.valTy = r.readI32Array(vc);
    fn.valDefInst = r.readI32Array(vc);
    fn.valDefBlock = r.readI32Array(vc);
    fn.valIsParam = r.readU8Array(vc);
    if (flagValMeta) {
      fn.valAliasRegion = r.readI32Array(vc);
      fn.valAddrSpace = r.readU8Array(vc);
      fn.valUniformity = r.readU8Array(vc);
      fn.valSecLabel = r.readU8Array(vc);
      fn.valFlags = r.readI32Array(vc);
      fn.valMetaCap = vc;
      fn.hasValMeta = 1;
    }
    if (flagVerifyMeta) {
      fn.vmUnitDimId = r.readI32Array(vc);
      fn.vmIntervalId = r.readI32Array(vc);
      fn.vmZonoId = r.readI32Array(vc);
      fn.vmDistId = r.readI32Array(vc);
      fn.vmCertId = r.readI32Array(vc);
      fn.vmGhostPredId = r.readI32Array(vc);
      fn.vmCap = vc;
      fn.hasVerifyMeta = 1;
    }
    if (flagUncertMeta) {
      fn.umLoBits = r.readI64Array(vc);
      fn.umHiBits = r.readI64Array(vc);
      fn.umDistKind = r.readU8Array(vc);
      fn.umCap = vc;
      fn.hasUncertMeta = 1;
    }
  } else {
    if (flagValMeta) fn.hasValMeta = 1;
    if (flagVerifyMeta) fn.hasVerifyMeta = 1;
    if (flagUncertMeta) fn.hasUncertMeta = 1;
  }
  if (r.failed != 0) return null;

  if (r.pos != bodyEnd) {
    setErr(errOut, "trailing bytes in function payload" as u8*);
    return null;
  }
  if ((posOut as usize) != 0) {
    posOut[0] = bodyEnd;
  }
  fn.cfgDirty = 1;
  return fn; }
}

export class MirModuleIndex {
  mod: MirModule;
  fnCount: i32;
  fnBodyHashes: u64*;
  fnOffsets: u32*;
  fnLengths: u32*;
  dataPtr: usize;
  dataLen: i32;

  constructor(
    mod: MirModule,
    fnCount: i32,
    fnBodyHashes: u64*,
    fnOffsets: u32*,
    fnLengths: u32*,
    dataPtr: usize,
    dataLen: i32
  ) {
    this.mod = mod;
    this.fnCount = fnCount;
    this.fnBodyHashes = fnBodyHashes;
    this.fnOffsets = fnOffsets;
    this.fnLengths = fnLengths;
    this.dataPtr = dataPtr;
    this.dataLen = dataLen;
  }
}

export function encodeMirModuleWithHashes(
  mod: MirModule,
  fnBodyHashes: u64*,
  fnHashCount: i32
): ByteBuffer {
  let buf = new ByteBuffer(4096);
  // 20-byte MIRB2 header
  writeI32(buf, MIRB_MAGIC);
  writeI32(buf, MIRB_VERSION);
  writeI32(buf, MIRB_FLAG_HAS_FN_INDEX); // flags
  writeI32(buf, 0); // payloadLen (patched below)
  writeI32(buf, 0); // checksum (patched below)

  // Types
  let tc = mod.tyCount;
  writeI32(buf, tc);
  if (tc > 0) {
    writeI32Array(buf, mod.tyKind, tc);
    writeI32Array(buf, mod.tyBits, tc);
    writeI32Array(buf, mod.tyElem, tc);
    writeI32Array(buf, mod.tyLenOrRank, tc);
    writeI32Array(buf, mod.tyAddrSpace, tc);
    writeI32Array(buf, mod.tyExtraStart, tc);
    writeI32Array(buf, mod.tyExtraCount, tc);
  }
  let tex = mod.tyExtraUsed;
  writeI32(buf, tex);
  if (tex > 0) {
    writeI32Array(buf, mod.tyExtra, tex);
  }

  // Structs
  let sc = mod.structCount;
  writeI32(buf, sc);
  for (let i: i32 = 0; i < sc; i += 1) {
    unsafe { writeBytesBlob(buf, mod.structNamePtr[i], mod.structNameLen[i]);
    writeI32(buf, mod.structSize[i]);
    writeI32(buf, mod.structAlign[i]);
    writeI32(buf, mod.structRepr[i]);
    buf.writeByte(mod.structIsValue[i] as i32);
    buf.writeByte(mod.structIsManaged[i] as i32);
    writeI32(buf, mod.structFieldStart[i]);
    writeI32(buf, mod.structFieldCount[i]); }
  }

  // Struct fields
  let fc = mod.fieldCount;
  writeI32(buf, fc);
  for (let i: i32 = 0; i < fc; i += 1) {
    unsafe { writeBytesBlob(buf, mod.fieldNamePtr[i], mod.fieldNameLen[i]);
    writeI32(buf, mod.fieldTy[i]);
    writeI32(buf, mod.fieldOffset[i]);
    writeI32(buf, mod.fieldSize[i]); }
  }

  // Globals
  let gc = mod.globalCount;
  writeI32(buf, gc);
  for (let i: i32 = 0; i < gc; i += 1) {
    unsafe { writeBytesBlob(buf, mod.globalNamePtr[i], mod.globalNameLen[i]);
    writeI32(buf, mod.globalTy[i]);
    buf.writeByte(mod.globalInitKind[i] as i32);
    writeI64(buf, mod.globalInitBits[i]);
    buf.writeByte(mod.globalAddrSpace[i] as i32);
    buf.writeByte(mod.globalLinkage[i] as i32);
    buf.writeByte(mod.globalIsConst[i] as i32); }
  }

  // Strings
  writeI32(buf, mod.dataLen);
  let stc = mod.strCount;
  writeI32(buf, stc);
  for (let i: i32 = 0; i < stc; i += 1) {
    unsafe { writeI32(buf, mod.strOffset[i]);
    writeBytesBlob(buf, mod.strPtr[i], mod.strLen[i]); }
  }

  // Certs
  let cc = mod.certCount;
  writeI32(buf, cc);
  if (cc > 0) {
    writeU8Array(buf, mod.certKind, cc);
    writeU8Array(buf, mod.certValid, cc);
    writeI32Array(buf, mod.certLocId, cc);
  }

  // Locs
  let lc = mod.locCount;
  writeI32(buf, lc);
  if (lc > 0) {
    writeI32Array(buf, mod.locFileId, lc);
    writeI32Array(buf, mod.locLine, lc);
    writeI32Array(buf, mod.locCol, lc);
    writeI32Array(buf, mod.locInlinedFrom, lc);
  }

  // Functions + MIRB2 function index table
  let fnc = mod.fnCount;
  writeI32(buf, fnc);
  let hasHashes = (fnBodyHashes as usize) != 0 && fnHashCount > 0;
  for (let fi: i32 = 0; fi < fnc; fi += 1) {
    unsafe { let hv: u64 = fnBodyHashes[fi] if (hasHashes && fi < fnHashCount) else (0 as u64);
    writeI64(buf, hv as i64); }
  }
  let offsetsTablePos = buf.len;
  for (let fi: i32 = 0; fi < fnc; fi += 1) {
    writeI32(buf, 0);
  }
  let lengthsTablePos = buf.len;
  for (let fi: i32 = 0; fi < fnc; fi += 1) {
    writeI32(buf, 0);
  }
  for (let fi: i32 = 0; fi < fnc; fi += 1) {
    let fnStartOff = buf.len as i32;
    encodeMirFunc(buf, mod, mod.getFunc(fi));
    let fnByteLen = (buf.len as i32) - fnStartOff;
    patchU32At(buf, offsetsTablePos + ((fi * 4) as isize), fnStartOff);
    patchU32At(buf, lengthsTablePos + ((fi * 4) as isize), fnByteLen);
  }

  let payloadLen = (buf.len - (MIRB_HEADER_BYTES as isize)) as i32;
  let checksum = fnv1a32((buf.data as usize) + (MIRB_HEADER_BYTES as usize), payloadLen);
  patchU32At(buf, 12, payloadLen);
  patchU32At(buf, 16, checksum);
  return buf;
}

export function encodeMirModule(mod: MirModule): ByteBuffer {
  return encodeMirModuleWithHashes(mod, 0 as u64*, 0);
}

export function decodeMirFuncAt(
  data: usize,
  len: i32,
  offset: u32,
  expectedLen: u32,
  mod: MirModule,
  fnId: i32,
  errOut: ByteBuffer?
): MirFunc? {
  if (data == 0 || len < 0) {
    setErr(errOut, "null or negative buffer" as u8*);
    return null;
  }
  let offU = offset as usize;
  let lenU = expectedLen as usize;
  let totalU = len as usize;
  if (offU > totalU || lenU > totalU - offU) {
    setErr(errOut, "function offset/length out of bounds" as u8*);
    return null;
  }
  let endOff = (offU + lenU) as i32;
  unsafe { let posBox = alloc(4) as i32*;
  posBox[0] = offU as i32;
  let fnOpt = decodeMirFunc(data, endOff, posBox, mod, fnId, errOut);
  if (fnOpt == null) return null;
  if (lenU > (0 as usize) && posBox[0] != endOff) {
    setErr(errOut, "function chunk length mismatch" as u8*);
    return null;
  }
  return fnOpt; }
}

export function decodeMirFuncByIndex(
  idx: MirModuleIndex,
  fnId: i32,
  errOut: ByteBuffer?
): MirFunc? {
  if ((idx as usize) == 0 || fnId < 0 || fnId >= idx.fnCount) {
    setErr(errOut, "function index out of bounds" as u8*);
    return null;
  }
  unsafe { return decodeMirFuncAt(
    idx.dataPtr,
    idx.dataLen,
    idx.fnOffsets[fnId],
    idx.fnLengths[fnId],
    idx.mod,
    fnId,
    errOut
  ); }
}

function decodeMirModuleTables(
  data: usize,
  len: i32,
  outFlags: i32*,
  outPos: i32*,
  errOut: ByteBuffer?
): MirModule? {
  if (data == 0 || len < MIRB_HEADER_BYTES) {
    setErr(errOut, "buffer too short for MIRB2 header" as u8*);
    return null;
  }
  let hdr = new MirBinReader(data, 0, len, errOut);
  let magic = hdr.readI32();
  let version = hdr.readI32();
  let flags = hdr.readI32();
  let payloadLen = hdr.readI32();
  let expectedSum = hdr.readI32();
  if (hdr.failed != 0) return null;
  if (magic != MIRB_MAGIC) {
    setErr(errOut, "invalid MIRB2 magic" as u8*);
    return null;
  }
  if (version != MIRB_VERSION) {
    setErr(errOut, "unsupported MIRB version" as u8*);
    return null;
  }
  if (payloadLen < 0 || payloadLen != len - MIRB_HEADER_BYTES) {
    setErr(errOut, "MIRB2 payload length mismatch" as u8*);
    return null;
  }
  let actualSum = fnv1a32(data + (MIRB_HEADER_BYTES as usize), payloadLen);
  if (actualSum != expectedSum) {
    setErr(errOut, "MIRB2 checksum mismatch" as u8*);
    return null;
  }
  unsafe { outFlags[0] = flags; }

  let r = new MirBinReader(data, MIRB_HEADER_BYTES, len, errOut);
  let mod = new MirModule();
  // Replace pre-initialized primitives & loc 0 with exact serialized tables.
  mod.tyCount = 0;
  mod.tyExtraUsed = 0;
  mod.locCount = 0;

  unsafe { let tmpLenPtr = alloc(4) as i32*;

  // Types
  let tc = r.readCount("negative tyCount" as u8*);
  if (tc > 0) {
    mod.tyKind = r.readI32Array(tc);
    mod.tyBits = r.readI32Array(tc);
    mod.tyElem = r.readI32Array(tc);
    mod.tyLenOrRank = r.readI32Array(tc);
    mod.tyAddrSpace = r.readI32Array(tc);
    mod.tyExtraStart = r.readI32Array(tc);
    mod.tyExtraCount = r.readI32Array(tc);
    mod.tyCount = tc;
    mod.tyCap = tc;
  }
  let tex = r.readCount("negative tyExtraUsed" as u8*);
  if (tex > 0) {
    mod.tyExtra = r.readI32Array(tex);
    mod.tyExtraUsed = tex;
    mod.tyExtraCap = tex;
  }
  if (r.failed != 0) return null;

  // Structs
  let sc = r.readCount("negative structCount" as u8*);
  if (r.failed != 0) return null;
  if (sc > 0) {
    mod.structNamePtr = alloc((sc as usize) * sizeof(usize)) as usize*;
    mod.structNameLen = alloc((sc as usize) * 4) as i32*;
    mod.structSize = alloc((sc as usize) * 4) as i32*;
    mod.structAlign = alloc((sc as usize) * 4) as i32*;
    mod.structRepr = alloc((sc as usize) * 4) as i32*;
    mod.structIsValue = alloc(sc as usize) as u8*;
    mod.structIsManaged = alloc(sc as usize) as u8*;
    mod.structFieldStart = alloc((sc as usize) * 4) as i32*;
    mod.structFieldCount = alloc((sc as usize) * 4) as i32*;
    mod.structCap = sc;
    zeroBytes(mod.structIsValue as usize, sc as usize);
    zeroBytes(mod.structIsManaged as usize, sc as usize);
    for (let i: i32 = 0; i < sc; i += 1) {
      let sName = r.readBytesAlloc(tmpLenPtr);
      mod.structNamePtr[i] = sName;
      mod.structNameLen[i] = tmpLenPtr[0];
      mod.structSize[i] = r.readI32();
      mod.structAlign[i] = r.readI32();
      mod.structRepr[i] = r.readI32();
      mod.structIsValue[i] = r.readU8() as u8;
      mod.structIsManaged[i] = r.readU8() as u8;
      mod.structFieldStart[i] = r.readI32();
      mod.structFieldCount[i] = r.readI32();
      if (r.failed != 0) return null;
    }
    mod.structCount = sc;
  }

  // Struct fields
  let fc = r.readCount("negative fieldCount" as u8*);
  if (r.failed != 0) return null;
  if (fc > 0) {
    mod.fieldNamePtr = alloc((fc as usize) * sizeof(usize)) as usize*;
    mod.fieldNameLen = alloc((fc as usize) * 4) as i32*;
    mod.fieldTy = alloc((fc as usize) * 4) as i32*;
    mod.fieldOffset = alloc((fc as usize) * 4) as i32*;
    mod.fieldSize = alloc((fc as usize) * 4) as i32*;
    mod.fieldCap = fc;
    for (let i: i32 = 0; i < fc; i += 1) {
      let fName = r.readBytesAlloc(tmpLenPtr);
      mod.fieldNamePtr[i] = fName;
      mod.fieldNameLen[i] = tmpLenPtr[0];
      mod.fieldTy[i] = r.readI32();
      mod.fieldOffset[i] = r.readI32();
      mod.fieldSize[i] = r.readI32();
      if (r.failed != 0) return null;
    }
    mod.fieldCount = fc;
  }
  for (let i: i32 = 0; i < sc; i += 1) {
    let fs = mod.structFieldStart[i];
    let fcnt = mod.structFieldCount[i];
    if (fs < 0 || fcnt < 0 || fcnt > fc - fs) {
      setErr(errOut, "struct field range out of bounds" as u8*);
      return null;
    }
  }

  // Globals
  let gc = r.readCount("negative globalCount" as u8*);
  if (r.failed != 0) return null;
  for (let i: i32 = 0; i < gc; i += 1) {
    let gName = r.readBytesAlloc(tmpLenPtr);
    let gNameLen = tmpLenPtr[0];
    let gTy = r.readI32();
    let gInit = r.readU8();
    let gBits = r.readI64();
    let gAs = r.readU8();
    let gLink = r.readU8();
    let gConst = r.readU8();
    if (r.failed != 0) return null;
    mod.addGlobal(gName, gNameLen, gTy, gInit, gBits, gAs, gLink, gConst);
  }

  // Strings
  let dataLen = r.readI32();
  let stc = r.readCount("negative strCount" as u8*);
  if (r.failed != 0) return null;
  if (dataLen < 0) {
    setErr(errOut, "negative dataLen" as u8*);
    return null;
  }
  for (let i: i32 = 0; i < stc; i += 1) {
    let sOff = r.readI32();
    let sPtr = r.readBytesAlloc(tmpLenPtr);
    let sLen = tmpLenPtr[0];
    if (r.failed != 0) return null;
    mod.addStringWithOffset(sPtr, sLen, sOff);
  }
  mod.dataLen = dataLen; }

  // Certs
  let cc = r.readCount("negative certCount" as u8*);
  if (cc > 0) {
    mod.certKind = r.readU8Array(cc);
    mod.certValid = r.readU8Array(cc);
    mod.certLocId = r.readI32Array(cc);
    mod.certCount = cc;
    mod.certCap = cc;
  }
  if (r.failed != 0) return null;

  // Locs
  let lc = r.readCount("negative locCount" as u8*);
  if (lc > 0) {
    mod.locFileId = r.readI32Array(lc);
    mod.locLine = r.readI32Array(lc);
    mod.locCol = r.readI32Array(lc);
    mod.locInlinedFrom = r.readI32Array(lc);
    mod.locCount = lc;
    mod.locCap = lc;
  }
  if (r.failed != 0) return null;

  unsafe { outPos[0] = r.pos; }
  return mod;
}

export function decodeMirModuleIndex(
  data: usize,
  len: i32,
  errOut: ByteBuffer?
): MirModuleIndex? {
  unsafe { let flagsBox = alloc(4) as i32*;
  let posBox = alloc(4) as i32*;
  let modOpt = decodeMirModuleTables(data, len, flagsBox, posBox, errOut);
  if (modOpt == null) return null;
  let mod = modOpt;
  let flags = flagsBox[0];
  let r = new MirBinReader(data, posBox[0], len, errOut);
  let fnc = r.readCount("negative fnCount" as u8*);
  if (r.failed != 0) return null;
  let fnHashes = 0 as u64*;
  let fnOffsets = 0 as u32*;
  let fnLengths = 0 as u32*;
  if ((flags & MIRB_FLAG_HAS_FN_INDEX) != 0) {
    if (fnc > 0) {
      fnHashes = r.readI64Array(fnc) as u64*;
      fnOffsets = r.readI32Array(fnc) as u32*;
      fnLengths = r.readI32Array(fnc) as u32*;
      if (r.failed != 0) return null;
      let totalU = len as usize;
      for (let fi: i32 = 0; fi < fnc; fi += 1) {
        let offU = fnOffsets[fi] as usize;
        let lenU = fnLengths[fi] as usize;
        if (offU > totalU || lenU > totalU - offU) {
          setErr(errOut, "MIRB2 function index out of bounds" as u8*);
          return null;
        }
      }
    }
  } else {
    // No index table: scan MIFN chunk headers linearly without decoding bodies.
    if (fnc > 0) {
      fnHashes = alloc((fnc as usize) * 8) as u64*;
      fnOffsets = alloc((fnc as usize) * 4) as u32*;
      fnLengths = alloc((fnc as usize) * 4) as u32*;
      let scanPos = r.pos;
      for (let fi: i32 = 0; fi < fnc; fi += 1) {
        if (len - scanPos < 8) {
          setErr(errOut, "truncated function header in MIRB2 scan" as u8*);
          return null;
        }
        let sh = new MirBinReader(data, scanPos, len, errOut);
        let fMagic = sh.readI32();
        let fBodyLen = sh.readI32();
        if (sh.failed != 0 || fMagic != MIRB_FN_MAGIC || fBodyLen < 0 || fBodyLen > len - sh.pos) {
          setErr(errOut, "corrupt function header in MIRB2 scan" as u8*);
          return null;
        }
        fnHashes[fi] = 0 as u64;
        fnOffsets[fi] = scanPos as u32;
        fnLengths[fi] = (8 + fBodyLen) as u32;
        scanPos = sh.pos + fBodyLen;
      }
    }
  }
  return new MirModuleIndex(mod, fnc, fnHashes, fnOffsets, fnLengths, data, len); }
}

export function decodeMirModule(data: usize, len: i32, errOut: ByteBuffer?): MirModule? {
  let idxOpt = decodeMirModuleIndex(data, len, errOut);
  if (idxOpt == null) return null;
  let idx = idxOpt;
  let mod = idx.mod;
  let fnc = idx.fnCount;
  if (fnc == 0) {
    return mod;
  }
  let maxEnd: i32 = 0;
  for (let fi: i32 = 0; fi < fnc; fi += 1) {
    unsafe { let off = idx.fnOffsets[fi];
    let flen = idx.fnLengths[fi];
    let fnOpt = decodeMirFuncAt(data, len, off, flen, mod, fi, errOut);
    if (fnOpt == null) return null;
    mod.addFunc(fnOpt);
    let endOff = (off as i32) + (flen as i32);
    if (endOff > maxEnd) maxEnd = endOff; }
  }
  if (maxEnd != len) {
    setErr(errOut, "trailing bytes in MIRB2 module" as u8*);
    return null;
  }
  return mod;
}
