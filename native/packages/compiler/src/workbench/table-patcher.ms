// SPDX-License-Identifier: AGPL-3.0-or-later
// Runtime TBLB v2 TLV Section Validator, Hot-Patcher & WASM Data/Custom Section Patcher.
// Allows swapping language parse tables and metadata at runtime with zero compiler recompilation.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DslLexer } from "../parse/lexer";
import {
  TBLB_CORE_FMT_COMB_U16,
  TBLB_CORE_FMT_COMB_U32,
  TBLB_MAGIC,
  TBLB_TAG_CORE,
  TBLB_VERSION_V1,
  TBLB_VERSION_V2,
  glrFindSection,
  glrLoadTablesBlob,
  glrLoadTablesBlobComb,
  glrLoadTablesBlobFieldMap,
  glrLoadTablesBlobFields,
  glrLoadTablesBlobLexer,
  glrLoadTablesBlobLspt,
  glrLoadTablesBlobPrec,
  glrLoadTablesBlobRecv,
  glrLoadTablesBlobSemt,
  glrLoadTablesBlobSymNames,
  glrWrapCombAsTableView,
  glrWriteTblbV2Container,
} from "../parse/table-codec";

// Validation status codes for `wbValidateTblb` / `wbPatchTblbIntoRuntime`
export const WB_TBLB_OK: i32 = 0;
export const WB_TBLB_ERR_TRUNCATED: i32 = -1;
export const WB_TBLB_ERR_BAD_MAGIC: i32 = -2;
export const WB_TBLB_ERR_BAD_VERSION: i32 = -3;
export const WB_TBLB_ERR_BAD_DIR: i32 = -4;
export const WB_TBLB_ERR_BAD_SECTION: i32 = -5;
export const WB_TBLB_ERR_MISSING_CORE: i32 = -6;
export const WB_TBLB_ERR_BAD_CORE: i32 = -7;
export const WB_TBLB_ERR_OVERLAP: i32 = -8;
export const WB_TBLB_ERR_LOAD_FAIL: i32 = -9;

// Runtime hot-patchable TBLB v2 table bundle.
export class WbRuntimeTables {
  generation: i32;
  blobPtr: usize;
  blobLen: i32;
  combTblPtr: usize;
  tblPtr: usize;
  termMapPtr: usize;
  precTblPtr: usize;
  fieldsPtr: usize;
  fieldCount: i32;
  fieldMapPtr: usize;
  fieldMapCount: i32;
  symNamesPtr: usize;
  symNameCount: i32;
  semtPtr: usize;
  semtCount: i32;
  recvTblPtr: usize;
  lsptTblPtr: usize;
  lexer: DslLexer?;

  constructor() {
    this.generation = 0;
    this.blobPtr = 0;
    this.blobLen = 0;
    this.combTblPtr = 0;
    this.tblPtr = 0;
    this.termMapPtr = 0;
    this.precTblPtr = 0;
    this.fieldsPtr = 0;
    this.fieldCount = 0;
    this.fieldMapPtr = 0;
    this.fieldMapCount = 0;
    this.symNamesPtr = 0;
    this.symNameCount = 0;
    this.semtPtr = 0;
    this.semtCount = 0;
    this.recvTblPtr = 0;
    this.lsptTblPtr = 0;
    this.lexer = null;
  }
}

export function wbNewRuntimeTables(): WbRuntimeTables {
  return new WbRuntimeTables();
}

export function wbTblbErrorName(code: i32): String {
  if (code >= WB_TBLB_OK) return "ok";
  if (code == WB_TBLB_ERR_TRUNCATED) return "truncated";
  if (code == WB_TBLB_ERR_BAD_MAGIC) return "bad-magic";
  if (code == WB_TBLB_ERR_BAD_VERSION) return "bad-version";
  if (code == WB_TBLB_ERR_BAD_DIR) return "bad-directory";
  if (code == WB_TBLB_ERR_BAD_SECTION) return "bad-section";
  if (code == WB_TBLB_ERR_MISSING_CORE) return "missing-core";
  if (code == WB_TBLB_ERR_BAD_CORE) return "bad-core";
  if (code == WB_TBLB_ERR_OVERLAP) return "overlapping-sections";
  if (code == WB_TBLB_ERR_LOAD_FAIL) return "load-failed";
  return "unknown-error";
}

function wbReadLeU32(p: usize, off: i32): i32 {
  unsafe {
    let b = p as u8*;
    return (b[off] as i32) |
      ((b[off + 1] as i32) << 8) |
      ((b[off + 2] as i32) << 16) |
      ((b[off + 3] as i32) << 24);
  }
}

function wbReadUleb(p: usize, pos: i32, limit: i32, nextOut: i32*): i32 {
  let result: i32 = 0;
  let shift: i32 = 0;
  let cur: i32 = pos;
  unsafe {
    let bytes = p as u8*;
    while (cur < limit) {
      let b: i32 = bytes[cur] as i32;
      cur += 1;
      result = result | ((b & 127) << shift);
      if ((b & 128) == 0) {
        nextOut[0] = cur;
        return result;
      }
      shift += 7;
      if (shift > 35) return -1;
    }
  }
  return -1;
}

function wbWriteUleb(out: ByteBuffer, val: i32): void {
  let v: i32 = val;
  let cont: bool = true;
  while (cont) {
    let b: i32 = v & 127;
    v = (v >> 7) & 33554431;
    if (v != 0) b = b | 128;
    else cont = false;
    out.writeByte(b);
  }
}

function wbWriteSleb(out: ByteBuffer, val: i32): void {
  let v: i32 = val;
  let more: bool = true;
  while (more) {
    let b: i32 = v & 127;
    v = v >> 7;
    let sign: i32 = b & 64;
    if ((v == 0 && sign == 0) || (v == -1 && sign != 0)) {
      more = false;
    } else {
      b = b | 128;
    }
    out.writeByte(b);
  }
}

function wbHasWasmMagic(p: usize, len: i32): bool {
  if (p == 0 || len < 8) return false;
  unsafe {
    let b = p as u8*;
    if ((b[0] as i32) != 0 || (b[1] as i32) != 97 || (b[2] as i32) != 115 || (b[3] as i32) != 109) return false;
    if ((b[4] as i32) != 1 || (b[5] as i32) != 0 || (b[6] as i32) != 0 || (b[7] as i32) != 0) return false;
  }
  return true;
}

function wbEmitActiveDataSeg(out: ByteBuffer, baseOffset: i32, blobPtr: usize, blobLen: i32): void {
  out.writeByte(0);  // active memory 0
  out.writeByte(65); // 0x41 i32.const
  wbWriteSleb(out, baseOffset);
  out.writeByte(11); // 0x0b end
  wbWriteUleb(out, blobLen);
  if (blobLen > 0 && blobPtr != 0) {
    unsafe { out.writeBytes(blobPtr as u8*, blobLen as isize); }
  }
}

// Validate a TBLB v2 TLV container (checks magic, version, section directory bounds, non-overlap, CORE header).
// Returns `WB_TBLB_OK` (0) when valid, or a negative `WB_TBLB_ERR_*` code.
export function wbValidateTblb(blobPtr: usize, blobLen: i32): i32 {
  if (blobPtr == 0 || blobLen < 12) return WB_TBLB_ERR_TRUNCATED;
  let magic = wbReadLeU32(blobPtr, 0);
  if (magic != TBLB_MAGIC) return WB_TBLB_ERR_BAD_MAGIC;
  let ver = wbReadLeU32(blobPtr, 4);
  if (ver == TBLB_VERSION_V1) {
    if (blobLen < 36) return WB_TBLB_ERR_TRUNCATED;
    let ns = wbReadLeU32(blobPtr, 8);
    let nt = wbReadLeU32(blobPtr, 12);
    if (ns <= 0 || nt <= 0) return WB_TBLB_ERR_BAD_CORE;
    return WB_TBLB_OK;
  }
  if (ver != TBLB_VERSION_V2) return WB_TBLB_ERR_BAD_VERSION;

  let secCount = wbReadLeU32(blobPtr, 8);
  if (secCount <= 0 || secCount > 4096) return WB_TBLB_ERR_BAD_DIR;
  let dirEnd64: i64 = 12i64 + (secCount as i64) * 12i64;
  if (dirEnd64 > (blobLen as i64)) return WB_TBLB_ERR_BAD_DIR;
  let dirEnd: i32 = dirEnd64 as i32;

  let hasCore = false;
  let coreOff: i32 = 0;
  let coreLen: i32 = 0;

  for (let i = 0; i < secCount; i += 1) {
    let eOff = 12 + i * 12;
    let tag = wbReadLeU32(blobPtr, eOff);
    let sOff = wbReadLeU32(blobPtr, eOff + 4);
    let sLen = wbReadLeU32(blobPtr, eOff + 8);
    if (sOff < dirEnd || sLen < 0) return WB_TBLB_ERR_BAD_SECTION;
    let sEnd64: i64 = (sOff as i64) + (sLen as i64);
    if (sEnd64 > (blobLen as i64)) return WB_TBLB_ERR_BAD_SECTION;

    // Check pairwise non-overlap for non-empty sections
    if (sLen > 0) {
      let sEnd: i32 = sEnd64 as i32;
      for (let j = i + 1; j < secCount; j += 1) {
        let jOff = 12 + j * 12;
        let oOff = wbReadLeU32(blobPtr, jOff + 4);
        let oLen = wbReadLeU32(blobPtr, jOff + 8);
        if (oLen > 0) {
          let oEnd: i32 = oOff + oLen;
          if (sOff < oEnd && oOff < sEnd) return WB_TBLB_ERR_OVERLAP;
        }
      }
    }

    if (tag == TBLB_TAG_CORE) {
      hasCore = true;
      coreOff = sOff;
      coreLen = sLen;
    }
  }

  if (!hasCore) return WB_TBLB_ERR_MISSING_CORE;
  if (coreLen < 44) return WB_TBLB_ERR_BAD_CORE;

  let fmt = wbReadLeU32(blobPtr, coreOff);
  if (fmt != TBLB_CORE_FMT_COMB_U16 && fmt != TBLB_CORE_FMT_COMB_U32) return WB_TBLB_ERR_BAD_CORE;
  let numStates = wbReadLeU32(blobPtr, coreOff + 4);
  let numTerms = wbReadLeU32(blobPtr, coreOff + 8);
  let numNonTerms = wbReadLeU32(blobPtr, coreOff + 12);
  let numProds = wbReadLeU32(blobPtr, coreOff + 16);
  let conflictLen = wbReadLeU32(blobPtr, coreOff + 20);
  if (numStates <= 0 || numTerms <= 0 || numNonTerms < 0 || numProds < 0 || conflictLen < 0) {
    return WB_TBLB_ERR_BAD_CORE;
  }
  return WB_TBLB_OK;
}

// Extract a raw TLV section slice by FourCC tag from a TBLB v2 blob (zero-copy).
@alloc(ManualScratch)
export function wbExtractTblbSection(
  blobPtr: usize,
  blobLen: i32,
  tag: i32,
  outPtr: usize*,
  outLen: i32*
): bool {
  if ((outPtr as usize) != 0) unsafe { outPtr[0] = 0; }
  if ((outLen as usize) != 0) unsafe { outLen[0] = 0; }
  if (blobPtr == 0 || blobLen < 12) return false;
  let scMk = scratchMark();
  let offOut: i32*;
  let lenOut: i32*;
  let ok = false;
  let sOff = 0;
  let sLen = 0;
  unsafe {
    offOut = scratchAlloc(4) as i32*;
    lenOut = scratchAlloc(4) as i32*;
    ok = glrFindSection(blobPtr, blobLen, tag, offOut, lenOut);
    sOff = offOut[0];
    sLen = lenOut[0];
  }
  scratchReset(scMk);
  if (!ok) return false;
  if ((outPtr as usize) != 0) unsafe { outPtr[0] = blobPtr + (sOff as usize); }
  if ((outLen as usize) != 0) unsafe { outLen[0] = sLen; }
  return true;
}

// Enumerate all TLV section directory entries in a TBLB v2 blob. Returns total section count (or -1 on error).
export function wbListTblbSections(
  blobPtr: usize,
  blobLen: i32,
  outTags: i32*,
  outOffs: i32*,
  outLens: i32*,
  maxOut: i32
): i32 {
  if (blobPtr == 0 || blobLen < 12) return -1;
  if (wbReadLeU32(blobPtr, 0) != TBLB_MAGIC || wbReadLeU32(blobPtr, 4) != TBLB_VERSION_V2) return -1;
  let secCount = wbReadLeU32(blobPtr, 8);
  if (secCount < 0 || 12i64 + (secCount as i64) * 12i64 > (blobLen as i64)) return -1;
  let n = secCount if secCount <= maxOut else maxOut;
  for (let i = 0; i < n; i += 1) {
    let eOff = 12 + i * 12;
    unsafe {
      if ((outTags as usize) != 0) outTags[i] = wbReadLeU32(blobPtr, eOff);
      if ((outOffs as usize) != 0) outOffs[i] = wbReadLeU32(blobPtr, eOff + 4);
      if ((outLens as usize) != 0) outLens[i] = wbReadLeU32(blobPtr, eOff + 8);
    }
  }
  return secCount;
}

// Rebuild a TBLB v2 blob replacing an existing section `tag` (or appending if absent).
// Preserves all other sections byte-for-byte. Returns output byte length or negative error code.
@alloc(ManualScratch)
export function wbReplaceTblbSection(
  blobPtr: usize,
  blobLen: i32,
  tag: i32,
  newSecPtr: usize,
  newSecLen: i32,
  out: ByteBuffer
): i32 {
  let vr = wbValidateTblb(blobPtr, blobLen);
  if (vr != WB_TBLB_OK) return vr;
  if (wbReadLeU32(blobPtr, 4) != TBLB_VERSION_V2) return WB_TBLB_ERR_BAD_VERSION;
  if (newSecLen < 0) return WB_TBLB_ERR_BAD_SECTION;

  let secCount = wbReadLeU32(blobPtr, 8);
  let maxSecs = secCount + 1;
  let scMk = scratchMark();
  let tags: i32*;
  let ptrs: usize*;
  let lens: i32*;
  let outCount = 0;
  let replaced = false;
  unsafe {
    tags = scratchAlloc((maxSecs as usize) * 4) as i32*;
    ptrs = scratchAlloc((maxSecs as usize) * 8) as usize*;
    lens = scratchAlloc((maxSecs as usize) * 4) as i32*;
    for (let i = 0; i < secCount; i += 1) {
      let eOff = 12 + i * 12;
      let t = wbReadLeU32(blobPtr, eOff);
      let sOff = wbReadLeU32(blobPtr, eOff + 4);
      let sLen = wbReadLeU32(blobPtr, eOff + 8);
      tags[outCount] = t;
      if (t == tag) {
        ptrs[outCount] = newSecPtr;
        lens[outCount] = newSecLen;
        replaced = true;
      } else {
        ptrs[outCount] = blobPtr + (sOff as usize);
        lens[outCount] = sLen;
      }
      outCount += 1;
    }
    if (!replaced) {
      tags[outCount] = tag;
      ptrs[outCount] = newSecPtr;
      lens[outCount] = newSecLen;
      outCount += 1;
    }
  }
  let written = glrWriteTblbV2Container(out, tags, ptrs, lens, outCount);
  scratchReset(scMk);
  return written;
}

// Atomically validate and hot-patch a TBLB v2 (or v1) blob into `rt`.
// On failure, existing tables in `rt` remain untouched and a negative error code is returned.
// On success, returns the incremented `rt.generation` (> 0).
@alloc(ManualScratch)
export function wbPatchTblbIntoRuntime(rt: WbRuntimeTables, blobPtr: usize, blobLen: i32): i32 {
  if ((rt as usize) == 0) return WB_TBLB_ERR_LOAD_FAIL;
  let vr = wbValidateTblb(blobPtr, blobLen);
  if (vr != WB_TBLB_OK) return vr;

  let ownedBlob = alloc(blobLen as usize);
  copyBytes(ownedBlob, blobPtr, blobLen as usize);
  let blob = String.new(ownedBlob, blobLen as isize);

  let scMk = scratchMark();
  let tmOut: usize*;
  let cntOut: i32*;
  unsafe {
    tmOut = scratchAlloc(8) as usize*;
    cntOut = scratchAlloc(4) as i32*;
    tmOut[0] = 0;
    cntOut[0] = 0;
  }

  let ver = wbReadLeU32(ownedBlob, 4);
  let combTblPtr: usize = 0;
  let tblPtr: usize = 0;
  if (ver == TBLB_VERSION_V2) {
    combTblPtr = glrLoadTablesBlobComb(blob, tmOut);
    if (combTblPtr != 0) {
      tblPtr = glrWrapCombAsTableView(combTblPtr);
    }
  } else {
    tblPtr = glrLoadTablesBlob(blob, tmOut);
  }
  if (tblPtr == 0) {
    scratchReset(scMk);
    return WB_TBLB_ERR_LOAD_FAIL;
  }

  let termMapPtr: usize = 0;
  unsafe { termMapPtr = tmOut[0]; }
  let precTblPtr = glrLoadTablesBlobPrec(blob);
  let fieldsPtr = glrLoadTablesBlobFields(blob, cntOut);
  let fieldCount = 0;
  unsafe { fieldCount = cntOut[0]; cntOut[0] = 0; }
  let fieldMapPtr = glrLoadTablesBlobFieldMap(blob, cntOut);
  let fieldMapCount = 0;
  unsafe { fieldMapCount = cntOut[0]; cntOut[0] = 0; }
  let symNamesPtr = glrLoadTablesBlobSymNames(blob, cntOut);
  let symNameCount = 0;
  unsafe { symNameCount = cntOut[0]; cntOut[0] = 0; }
  let semtPtr = glrLoadTablesBlobSemt(blob, cntOut);
  let semtCount = 0;
  unsafe { semtCount = cntOut[0]; }
  let recvTblPtr = glrLoadTablesBlobRecv(blob);
  let lsptTblPtr = glrLoadTablesBlobLspt(blob);
  scratchReset(scMk);

  let lex = new DslLexer(0, 0);
  glrLoadTablesBlobLexer(blob, lex);

  // Atomic swap after full load succeeds
  rt.blobPtr = ownedBlob;
  rt.blobLen = blobLen;
  rt.combTblPtr = combTblPtr;
  rt.tblPtr = tblPtr;
  rt.termMapPtr = termMapPtr;
  rt.precTblPtr = precTblPtr;
  rt.fieldsPtr = fieldsPtr;
  rt.fieldCount = fieldCount;
  rt.fieldMapPtr = fieldMapPtr;
  rt.fieldMapCount = fieldMapCount;
  rt.symNamesPtr = symNamesPtr;
  rt.symNameCount = symNameCount;
  rt.semtPtr = semtPtr;
  rt.semtCount = semtCount;
  rt.recvTblPtr = recvTblPtr;
  rt.lsptTblPtr = lsptTblPtr;
  rt.lexer = lex;
  rt.generation += 1;
  return rt.generation;
}

// ============================================================================
// WASM Binary Data-Section & Custom-Section Patchers (for `msc build-lang`)
// ============================================================================

// Patch `wasmPtr[0..wasmLen]` by appending an active linear-memory Data segment at `baseOffset`
// containing `blobPtr[0..blobLen]`. Updates DataCount (section 12) if present, or creates Data (section 11).
// Returns total patched WASM byte length in `out`, or -1 on malformed input.
@alloc(ManualScratch)
export function wbPatchWasmDataSection(
  wasmPtr: usize,
  wasmLen: i32,
  baseOffset: i32,
  blobPtr: usize,
  blobLen: i32,
  out: ByteBuffer
): i32 {
  if (!wbHasWasmMagic(wasmPtr, wasmLen) || (out as usize) == 0) return -1;
  unsafe { out.writeBytes(wasmPtr as u8*, 8); }

  let scMk = scratchMark();
  let nextOut: i32*;
  unsafe { nextOut = scratchAlloc(8) as i32*; }
  let pos: i32 = 8;
  let patchedData = false;

  while (pos < wasmLen) {
    let secStart = pos;
    let secId = 0;
    unsafe { secId = (wasmPtr as u8*)[pos] as i32; }
    pos += 1;
    let secLen = wbReadUleb(wasmPtr, pos, wasmLen, nextOut);
    if (secLen < 0) {
      scratchReset(scMk);
      return -1;
    }
    let payStart = 0;
    unsafe { payStart = nextOut[0]; }
    let payEnd = payStart + secLen;
    if (payEnd > wasmLen) {
      scratchReset(scMk);
      return -1;
    }

    if (secId == 0 && !patchedData) {
      let freshSec = new ByteBuffer((blobLen + 32) as isize);
      wbWriteUleb(freshSec, 1);
      wbEmitActiveDataSeg(freshSec, baseOffset, blobPtr, blobLen);
      out.writeByte(11);
      wbWriteUleb(out, freshSec.len as i32);
      out.writeBytes(freshSec.data, freshSec.len);
      patchedData = true;
    }

    if (secId == 5) {
      let memCnt = wbReadUleb(wasmPtr, payStart, payEnd, nextOut);
      let cur = 0;
      unsafe { cur = nextOut[0]; }
      let neededPages = ((baseOffset + blobLen + 65535) >> 16) + 2;
      let rewroteMem = false;
      if (memCnt == 1 && cur < payEnd) {
        let flags = 0;
        unsafe { flags = (wasmPtr as u8*)[cur] as i32; }
        cur += 1;
        let minPages = wbReadUleb(wasmPtr, cur, payEnd, nextOut);
        unsafe { cur = nextOut[0]; }
        let hasMax = (flags & 1) != 0;
        let maxPages = wbReadUleb(wasmPtr, cur, payEnd, nextOut) if hasMax && cur < payEnd else 0;
        if (minPages >= 0 && neededPages > minPages) {
          let memBuf = new ByteBuffer(32);
          wbWriteUleb(memBuf, 1);
          memBuf.writeByte(flags);
          wbWriteUleb(memBuf, neededPages);
          if (hasMax) {
            wbWriteUleb(memBuf, neededPages if maxPages < neededPages else maxPages);
          }
          out.writeByte(5);
          wbWriteUleb(out, memBuf.len as i32);
          out.writeBytes(memBuf.data, memBuf.len);
          rewroteMem = true;
        }
      }
      if (!rewroteMem) {
        unsafe { out.writeBytes((wasmPtr + (secStart as usize)) as u8*, (payEnd - secStart) as isize); }
      }
    } else if (secId == 12) {
      let dc = wbReadUleb(wasmPtr, payStart, payEnd, nextOut);
      if (dc < 0) {
        scratchReset(scMk);
        return -1;
      }
      let dcBuf = new ByteBuffer(16);
      wbWriteUleb(dcBuf, dc + 1);
      out.writeByte(12);
      wbWriteUleb(out, dcBuf.len as i32);
      out.writeBytes(dcBuf.data, dcBuf.len);
    } else if (secId == 11) {
      let segCnt = wbReadUleb(wasmPtr, payStart, payEnd, nextOut);
      if (segCnt < 0) {
        scratchReset(scMk);
        return -1;
      }
      let restStart = 0;
      unsafe { restStart = nextOut[0]; }
      let restLen = payEnd - restStart;
      let dataBuf = new ByteBuffer((restLen + blobLen + 64) as isize);
      wbWriteUleb(dataBuf, segCnt + 1);
      if (restLen > 0) {
        unsafe { dataBuf.writeBytes((wasmPtr + (restStart as usize)) as u8*, restLen as isize); }
      }
      wbEmitActiveDataSeg(dataBuf, baseOffset, blobPtr, blobLen);
      out.writeByte(11);
      wbWriteUleb(out, dataBuf.len as i32);
      out.writeBytes(dataBuf.data, dataBuf.len);
      patchedData = true;
    } else {
      unsafe { out.writeBytes((wasmPtr + (secStart as usize)) as u8*, (payEnd - secStart) as isize); }
    }
    pos = payEnd;
  }

  if (!patchedData) {
    let freshSec = new ByteBuffer((blobLen + 32) as isize);
    wbWriteUleb(freshSec, 1);
    wbEmitActiveDataSeg(freshSec, baseOffset, blobPtr, blobLen);
    out.writeByte(11);
    wbWriteUleb(out, freshSec.len as i32);
    out.writeBytes(freshSec.data, freshSec.len);
  }
  scratchReset(scMk);
  return out.len as i32;
}

// Append a named Custom section (id=0) to a WASM module. Returns new byte length or -1 on invalid WASM.
export function wbAppendWasmCustomSection(
  wasmPtr: usize,
  wasmLen: i32,
  namePtr: usize,
  nameLen: i32,
  payloadPtr: usize,
  payloadLen: i32,
  out: ByteBuffer
): i32 {
  if (!wbHasWasmMagic(wasmPtr, wasmLen) || (out as usize) == 0) return -1;
  unsafe { out.writeBytes(wasmPtr as u8*, wasmLen as isize); }
  let secBody = new ByteBuffer((nameLen + payloadLen + 16) as isize);
  wbWriteUleb(secBody, nameLen);
  if (nameLen > 0 && namePtr != 0) unsafe { secBody.writeBytes(namePtr as u8*, nameLen as isize); }
  if (payloadLen > 0 && payloadPtr != 0) unsafe { secBody.writeBytes(payloadPtr as u8*, payloadLen as isize); }
  out.writeByte(0);
  wbWriteUleb(out, secBody.len as i32);
  out.writeBytes(secBody.data, secBody.len);
  return out.len as i32;
}

// Locate a named Custom section in `wasmPtr[0..wasmLen]`. Sets payload offset/length in `outOff[0]`/`outLen[0]`.
@alloc(ManualScratch)
export function wbFindWasmCustomSection(
  wasmPtr: usize,
  wasmLen: i32,
  namePtr: usize,
  nameLen: i32,
  outOff: i32*,
  outLen: i32*
): bool {
  if (!wbHasWasmMagic(wasmPtr, wasmLen)) return false;
  let scMk = scratchMark();
  let nextOut: i32*;
  unsafe { nextOut = scratchAlloc(8) as i32*; }
  let pos: i32 = 8;

  while (pos < wasmLen) {
    let secId = 0;
    unsafe { secId = (wasmPtr as u8*)[pos] as i32; }
    pos += 1;
    let secLen = wbReadUleb(wasmPtr, pos, wasmLen, nextOut);
    if (secLen < 0) {
      scratchReset(scMk);
      return false;
    }
    let payStart = 0;
    unsafe { payStart = nextOut[0]; }
    let payEnd = payStart + secLen;
    if (payEnd > wasmLen) {
      scratchReset(scMk);
      return false;
    }
    if (secId == 0) {
      let nl = wbReadUleb(wasmPtr, payStart, payEnd, nextOut);
      let ns = 0;
      unsafe { ns = nextOut[0]; }
      if (nl >= 0 && nl == nameLen && ns + nl <= payEnd) {
        if (bytesSliceEqual(wasmPtr + (ns as usize), nl as usize, namePtr, nameLen as usize)) {
          unsafe {
            if ((outOff as usize) != 0) outOff[0] = ns + nl;
            if ((outLen as usize) != 0) outLen[0] = payEnd - (ns + nl);
          }
          scratchReset(scMk);
          return true;
        }
      }
    }
    pos = payEnd;
  }
  scratchReset(scMk);
  return false;
}
