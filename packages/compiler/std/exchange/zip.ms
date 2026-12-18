// SPDX-License-Identifier: AGPL-3.0-or-later
// High-speed linear-memory ZIP archive reader/writer (Stored & DEFLATE) + IEEE 802.3 CRC-32.

import { stdAlloc, stdSliceEq } from "../alloc/arena";
import { stdScratchAlloc as scratchAlloc, stdScratchMark as scratchMark, stdScratchReset as scratchReset } from "../alloc/arena";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufU32,
} from "../text/buf";
import { inflateDeflate } from "../text/inflate";

const ZIP_SIG_LFH: i32 = 0x04034B50;
const ZIP_SIG_CDH: i32 = 0x02014B50;
const ZIP_SIG_EOCD: i32 = 0x06054B50;

let crcTablePtr: usize = 0;

function ensureCrcTable(): usize {
  if (crcTablePtr != 0) return crcTablePtr;
  let tbl: usize = stdAlloc(1024);
  let poly: i64 = 0xEDB88320 as i64;
  for (let i: i32 = 0; i < 256; i += 1) {
    let c: i64 = i as i64;
    for (let k: i32 = 0; k < 8; k += 1) {
      if ((c & (1i64)) != (0i64)) {
        c = poly ^ ((c >> (1i64)) & (0x7FFFFFFF as i64));
      } else {
        c = (c >> (1i64)) & (0x7FFFFFFF as i64);
      }
    }
    store<i32>(tbl + ((i * 4) as usize), (c & (0xFFFFFFFF as i64)) as i32);
  }
  crcTablePtr = tbl;
  return tbl;
}

export function zipCrc32(dataPtr: usize, len: i32): i32 {
  if (dataPtr == 0 || len <= 0) return 0;
  let tbl: usize = ensureCrcTable();
  let c: i64 = 0xFFFFFFFF as i64;
  for (let i: i32 = 0; i < len; i += 1) {
    let b: i64 = (load<u8>(dataPtr + (i as usize)) as i64) & (255i64);
    let idx: i32 = ((c ^ b) & (255i64)) as i32;
    let tVal: i64 = (load<i32>(tbl + ((idx * 4) as usize)) as i64) & (0xFFFFFFFF as i64);
    c = tVal ^ ((c >> (8i64)) & (0x00FFFFFF as i64));
  }
  return ((c ^ (0xFFFFFFFF as i64)) & (0xFFFFFFFF as i64)) as i32;
}

@inline
function writeU16LE(b: usize, v: i32): void {
  stdBufByte(b, v & 255);
  stdBufByte(b, (v >> 8) & 255);
}

@inline
function readU16LE(p: usize, off: i32): i32 {
  return (load<u8>(p + (off as usize)) as i32) | ((load<u8>(p + ((off + 1) as usize)) as i32) << 8);
}

@inline
function readU32LE(p: usize, off: i32): i32 {
  return (
    (load<u8>(p + (off as usize)) as i32) |
    ((load<u8>(p + ((off + 1) as usize)) as i32) << 8) |
    ((load<u8>(p + ((off + 2) as usize)) as i32) << 16) |
    ((load<u8>(p + ((off + 3) as usize)) as i32) << 24)
  );
}

// --- ZipWriter (SoA entry metadata + linear body buffer) ---

export struct ZipWriter {
  count: i32;
  cap: i32;
  bodyBuf: usize;
  nameLens: ptr<i32>;
  dataLens: ptr<i32>;
  crcs: ptr<i32>;
  localOffs: ptr<i32>;
}

export function zipWriterNew(cap: i32): usize {
  let c: i32 = cap if cap > 4 else 16;
  let wp: usize = stdAlloc(sizeof(ZipWriter));
  if (wp == 0) return 0;
  let w: ZipWriter = (wp as ZipWriter);
  w.count = 0;
  w.cap = c;
  w.bodyBuf = stdBufNew(1024);
  w.nameLens = stdAlloc(c * 4) as ptr<i32>;
  w.dataLens = stdAlloc(c * 4) as ptr<i32>;
  w.crcs = stdAlloc(c * 4) as ptr<i32>;
  w.localOffs = stdAlloc(c * 4) as ptr<i32>;
  return wp;
}

function zipWriterGrow(w: ZipWriter): void {
  let nc: i32 = w.cap * 2;
  let nNameLens: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nDataLens: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nCrcs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nLocalOffs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < w.count; i += 1) {
    nNameLens[i] = w.nameLens[i];
    nDataLens[i] = w.dataLens[i];
    nCrcs[i] = w.crcs[i];
    nLocalOffs[i] = w.localOffs[i];
  }
  w.nameLens = nNameLens;
  w.dataLens = nDataLens;
  w.crcs = nCrcs;
  w.localOffs = nLocalOffs;
  w.cap = nc;
}

export function zipWriterAddStored(
  wPtr: usize,
  namePtr: usize,
  nameLen: i32,
  dataPtr: usize,
  dataLen: i32
): i32 {
  if (wPtr == 0 || namePtr == 0 || nameLen <= 0 || nameLen > 65535 || dataLen < 0) return -1;
  if (dataLen > 0 && dataPtr == 0) return -1;
  let w: ZipWriter = (wPtr as ZipWriter);
  if (w.count >= w.cap) zipWriterGrow(w);

  let crc: i32 = zipCrc32(dataPtr, dataLen);
  let localOff: i32 = stdBufLen(w.bodyBuf);
  let b: usize = w.bodyBuf;

  // Local File Header (30 bytes + name + payload)
  stdBufU32(b, ZIP_SIG_LFH);
  writeU16LE(b, 20);      // Version needed (2.0)
  writeU16LE(b, 0x0800);  // UTF-8 filename flag
  writeU16LE(b, 0);       // Method 0 = stored
  writeU16LE(b, 0);       // Mod time
  writeU16LE(b, 0x0021);  // Mod date (1980-01-01)
  stdBufU32(b, crc);
  stdBufU32(b, dataLen);
  stdBufU32(b, dataLen);
  writeU16LE(b, nameLen);
  writeU16LE(b, 0);       // Extra field length
  stdBufSlice(b, namePtr, nameLen);
  if (dataLen > 0) stdBufSlice(b, dataPtr, dataLen);

  let idx: i32 = w.count;
  w.nameLens[idx] = nameLen;
  w.dataLens[idx] = dataLen;
  w.crcs[idx] = crc;
  w.localOffs[idx] = localOff;
  w.count = idx + 1;
  return idx;
}

export function zipWriterFinish(wPtr: usize, out: ptr<Buf>): i32 {
  if (wPtr == 0 || (out as usize) == 0) return -1;
  let w: ZipWriter = (wPtr as ZipWriter);
  let b: usize = out as usize;
  let baseOff: i32 = stdBufLen(b);

  let bodyPtr: usize = stdBufDataPtr(w.bodyBuf);
  let bodyLen: i32 = stdBufLen(w.bodyBuf);
  if (bodyLen > 0) stdBufSlice(b, bodyPtr, bodyLen);

  let cdStart: i32 = stdBufLen(b) - baseOff;
  for (let i: i32 = 0; i < w.count; i += 1) {
    let lOff: i32 = w.localOffs[i];
    let nLen: i32 = w.nameLens[i];
    let dLen: i32 = w.dataLens[i];
    let crc: i32 = w.crcs[i];
    let nPtr: usize = bodyPtr + ((lOff + 30) as usize);

    stdBufU32(b, ZIP_SIG_CDH);
    writeU16LE(b, 20);      // Version made by
    writeU16LE(b, 20);      // Version needed
    writeU16LE(b, 0x0800);  // UTF-8 flag
    writeU16LE(b, 0);       // Method 0 = stored
    writeU16LE(b, 0);       // Mod time
    writeU16LE(b, 0x0021);  // Mod date
    stdBufU32(b, crc);
    stdBufU32(b, dLen);
    stdBufU32(b, dLen);
    writeU16LE(b, nLen);
    writeU16LE(b, 0);       // Extra length
    writeU16LE(b, 0);       // Comment length
    writeU16LE(b, 0);       // Disk number start
    writeU16LE(b, 0);       // Internal file attrs
    stdBufU32(b, 0);        // External file attrs
    stdBufU32(b, lOff);     // Relative offset of local header
    stdBufSlice(b, nPtr, nLen);
  }
  let cdSize: i32 = (stdBufLen(b) - baseOff) - cdStart;

  // End of Central Directory (22 bytes)
  stdBufU32(b, ZIP_SIG_EOCD);
  writeU16LE(b, 0);         // Disk number
  writeU16LE(b, 0);         // CD start disk
  writeU16LE(b, w.count);   // Entries on disk
  writeU16LE(b, w.count);   // Total entries
  stdBufU32(b, cdSize);
  stdBufU32(b, cdStart);
  writeU16LE(b, 0);         // Comment length

  return stdBufLen(b) - baseOff;
}

// --- ZipReader (SoA Central Directory index + Stored / DEFLATE extractor) ---

export struct ZipReader {
  zipPtr: usize;
  zipLen: i32;
  count: i32;
  cap: i32;
  namePtrs: ptr<usize>;
  nameLens: ptr<i32>;
  methods: ptr<i32>;
  crcs: ptr<i32>;
  compSizes: ptr<i32>;
  uncompSizes: ptr<i32>;
  localOffs: ptr<i32>;
}

function zipReaderGrow(r: ZipReader): void {
  let nc: i32 = r.cap * 2;
  let nNamePtrs: ptr<usize> = stdAlloc(nc * sizeof(usize)) as ptr<usize>;
  let nNameLens: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nMethods: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nCrcs: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nComp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nUncomp: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nLocal: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < r.count; i += 1) {
    nNamePtrs[i] = r.namePtrs[i];
    nNameLens[i] = r.nameLens[i];
    nMethods[i] = r.methods[i];
    nCrcs[i] = r.crcs[i];
    nComp[i] = r.compSizes[i];
    nUncomp[i] = r.uncompSizes[i];
    nLocal[i] = r.localOffs[i];
  }
  r.namePtrs = nNamePtrs;
  r.nameLens = nNameLens;
  r.methods = nMethods;
  r.crcs = nCrcs;
  r.compSizes = nComp;
  r.uncompSizes = nUncomp;
  r.localOffs = nLocal;
  r.cap = nc;
}

export function zipReaderOpen(zipPtr: usize, zipLen: i32): usize {
  if (zipPtr == 0 || zipLen < 22) return 0;

  let minSearch: i32 = zipLen - 65557;
  if (minSearch < 0) minSearch = 0;
  let eocdOff: i32 = -1;
  let scan: i32 = zipLen - 22;
  while (scan >= minSearch) {
    if (readU32LE(zipPtr, scan) == ZIP_SIG_EOCD) {
      let cmtLen: i32 = readU16LE(zipPtr, scan + 20);
      if (scan + 22 + cmtLen <= zipLen) {
        eocdOff = scan;
        break;
      }
    }
    scan -= 1;
  }
  if (eocdOff < 0) return 0;

  let totalEntries: i32 = readU16LE(zipPtr, eocdOff + 10);
  let cdSize: i32 = readU32LE(zipPtr, eocdOff + 12);
  let cdOff: i32 = readU32LE(zipPtr, eocdOff + 16);
  if (cdOff < 0 || cdSize < 0 || cdOff + cdSize > zipLen) return 0;

  let initCap: i32 = totalEntries if totalEntries > 8 else 16;
  let rp: usize = stdAlloc(sizeof(ZipReader));
  if (rp == 0) return 0;
  let r: ZipReader = (rp as ZipReader);
  r.zipPtr = zipPtr;
  r.zipLen = zipLen;
  r.count = 0;
  r.cap = initCap;
  r.namePtrs = stdAlloc(initCap * sizeof(usize)) as ptr<usize>;
  r.nameLens = stdAlloc(initCap * 4) as ptr<i32>;
  r.methods = stdAlloc(initCap * 4) as ptr<i32>;
  r.crcs = stdAlloc(initCap * 4) as ptr<i32>;
  r.compSizes = stdAlloc(initCap * 4) as ptr<i32>;
  r.uncompSizes = stdAlloc(initCap * 4) as ptr<i32>;
  r.localOffs = stdAlloc(initCap * 4) as ptr<i32>;

  let pos: i32 = cdOff;
  let cdEnd: i32 = cdOff + cdSize;
  while (pos + 46 <= cdEnd && readU32LE(zipPtr, pos) == ZIP_SIG_CDH) {
    let method: i32 = readU16LE(zipPtr, pos + 10);
    let crcExp: i32 = readU32LE(zipPtr, pos + 16);
    let compSize: i32 = readU32LE(zipPtr, pos + 20);
    let uncompSize: i32 = readU32LE(zipPtr, pos + 24);
    let nameLen: i32 = readU16LE(zipPtr, pos + 28);
    let extraLen: i32 = readU16LE(zipPtr, pos + 30);
    let commentLen: i32 = readU16LE(zipPtr, pos + 32);
    let localOff: i32 = readU32LE(zipPtr, pos + 42);

    if (pos + 46 + nameLen > cdEnd) return 0;
    let namePtr: usize = zipPtr + ((pos + 46) as usize);
    pos += 46 + nameLen + extraLen + commentLen;

    if (r.count >= r.cap) zipReaderGrow(r);
    let idx: i32 = r.count;
    r.namePtrs[idx] = namePtr;
    r.nameLens[idx] = nameLen;
    r.methods[idx] = method;
    r.crcs[idx] = crcExp;
    r.compSizes[idx] = compSize;
    r.uncompSizes[idx] = uncompSize;
    r.localOffs[idx] = localOff;
    r.count = idx + 1;
  }

  return rp;
}

export function zipReaderCount(rPtr: usize): i32 {
  return (rPtr as ZipReader).count if rPtr != 0 else 0;
}

export function zipReaderNamePtr(rPtr: usize, idx: i32): usize {
  if (rPtr == 0 || idx < 0) return 0;
  let r: ZipReader = (rPtr as ZipReader);
  if (idx >= r.count) return 0;
  return r.namePtrs[idx];
}

export function zipReaderNameLen(rPtr: usize, idx: i32): i32 {
  if (rPtr == 0 || idx < 0) return 0;
  let r: ZipReader = (rPtr as ZipReader);
  if (idx >= r.count) return 0;
  return r.nameLens[idx];
}

export function zipReaderFind(rPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (rPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  let r: ZipReader = (rPtr as ZipReader);
  for (let i: i32 = 0; i < r.count; i += 1) {
    if (stdSliceEq(r.namePtrs[i], r.nameLens[i], namePtr, nameLen)) return i;
  }
  return -1;
}

export function zipReaderExtract(rPtr: usize, idx: i32, out: ptr<Buf>): i32 {
  if (rPtr == 0 || (out as usize) == 0 || idx < 0) return -1;
  let r: ZipReader = (rPtr as ZipReader);
  if (idx >= r.count) return -1;

  let localOff: i32 = r.localOffs[idx];
  if (localOff < 0 || localOff + 30 > r.zipLen) return -1;
  if (readU32LE(r.zipPtr, localOff) != ZIP_SIG_LFH) return -1;

  let lNameLen: i32 = readU16LE(r.zipPtr, localOff + 26);
  let lExtraLen: i32 = readU16LE(r.zipPtr, localOff + 28);
  let dataStart: i32 = localOff + 30 + lNameLen + lExtraLen;
  let compSize: i32 = r.compSizes[idx];
  if (compSize < 0 || dataStart + compSize > r.zipLen) return -1;

  let method: i32 = r.methods[idx];
  let crcExp: i32 = r.crcs[idx];
  let outBuf: usize = out as usize;

  if (method == 0) {
    let decPtr: usize = r.zipPtr + (dataStart as usize);
    if (zipCrc32(decPtr, compSize) != crcExp) return -4;
    if (compSize > 0) stdBufSlice(outBuf, decPtr, compSize);
    return compSize;
  }

  if (method == 8) {
    let uncompSize: i32 = r.uncompSizes[idx];
    let mark: usize = scratchMark();
    let scratch: usize = scratchAlloc(8192);
    let cap: i32 = (uncompSize + 64) if uncompSize > 0 else (compSize * 16 + 4096);
    let tmp: usize = scratchAlloc(cap);
    let got: i32 = inflateDeflate(r.zipPtr + (dataStart as usize), compSize, tmp, cap, scratch);
    if (got == -7 || got == -9 || got == -3) {
      scratchReset(mark);
      scratch = scratchAlloc(8192);
      cap = cap * 4;
      tmp = scratchAlloc(cap);
      got = inflateDeflate(r.zipPtr + (dataStart as usize), compSize, tmp, cap, scratch);
    }
    if (got < 0) {
      scratchReset(mark);
      return -2;
    }
    if (zipCrc32(tmp, got) != crcExp) {
      scratchReset(mark);
      return -4;
    }
    if (got > 0) stdBufSlice(outBuf, tmp, got);
    scratchReset(mark);
    return got;
  }

  return -3;
}
