// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistent Block-Backed SimpleFS (SFS1) — Zero-Alloc Placement Runtime.
// Architecture-neutral across x86_64, AArch64, RISC-V32, and WASM via callIndirect1(blkOpFn, reqPtr).
import { stdScratchAlloc } from "../alloc/arena";
import {
  KERR_EXIST,
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  memCopy,
  memZero,
} from "../sys/core/types";

// On-disk persistent layout constants
export const SFS_MAGIC: u32 = 0x53465331 as u32; // "SFS1"
export const SFS_VERSION: u32 = 1 as u32;
export const SFS_BLK_SIZE: i32 = 4096;
export const SFS_MAX_INODES: i32 = 64;
export const SFS_MAX_NAME: i32 = 28;
export const SFS_DIRECT_BLOCKS: i32 = 8;

export const SFS_TYPE_FREE: i32 = 0;
export const SFS_TYPE_FILE: i32 = 1;
export const SFS_TYPE_DIR: i32 = 2;

export const SFS_BLK_READ: i32 = 0;
export const SFS_BLK_WRITE: i32 = 1;

const SFS_MIN_BLOCKS: u32 = 5 as u32;
const SFS_MAX_BLOCKS: u32 = 32768 as u32; // 1 x 4KB bitmap block = 32768 bits
const SFS_BITMAP_LBA: u32 = 1 as u32;
const SFS_INODE_LBA: u32 = 2 as u32;
const SFS_DATA_START_LBA: u32 = 3 as u32;
const SFS_DIR_ENTRY_CAP: i32 = 128; // 4096 / 32

// Block I/O request packet passed to callIndirect1(blkOpFn, reqPtr as usize).
export struct SfsBlkReq {
  devCtx: usize;
  op: i32;
  lba: u32;
  bufPtr: usize;
  count: i32;
}

// On-disk Superblock stored at LBA 0 (56 bytes, checksum covers fields 0..48).
export struct SfsSuperblock {
  magic: u32;
  version: u32;
  blockSize: u32;
  totalBlocks: u32;
  inodeCount: u32;
  bitmapStartLba: u32;
  bitmapBlocks: u32;
  inodeTableStartLba: u32;
  inodeTableBlocks: u32;
  dataStartLba: u32;
  rootDirLba: u32;
  freeBlocks: u32;
  freeInodes: u32;
  checksum: u32;
}

// Fixed 48-byte on-disk Inode descriptor (64 inodes = 3072B, fits in 1 x 4KB block).
export struct SfsInode {
  ftype: i32;
  size: u32;
  blocks: u32;
  flags: u32;
  direct0: u32;
  direct1: u32;
  direct2: u32;
  direct3: u32;
  direct4: u32;
  direct5: u32;
  direct6: u32;
  direct7: u32;
}

// Fixed 32-byte on-disk Directory Entry (ino = 0 marks free slot).
export struct SfsDirEntry {
  ino: u32;
  name0: u32;
  name1: u32;
  name2: u32;
  name3: u32;
  name4: u32;
  name5: u32;
  name6: u32;
}

// Placement-allocated SimpleFS runtime handle.
export struct SimpleFs {
  blkOpFn: usize;
  devCtx: usize;
  mounted: i32;
  dirty: i32;
  sbPtr: usize;
  bitmapPtr: usize;
  inodesPtr: usize;
  dirBufPtr: usize;
  scratchPtr: usize;
  reqPtr: usize;
}

function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

// Guard unaligned copies (e.g., SfsDirEntry name at +4 or unaligned file offsets)
// so baremetal AArch64 with MMU off never triggers Device-nGnRnE alignment faults.
@no_alloc
function sfsSafeCopy(dst: usize, src: usize, bytes: i32): void {
  if (dst == 0 || src == 0 || bytes <= 0) return;
  if ((((dst as i64) | (src as i64)) & (7 as i64)) == (0 as i64)) {
    memCopy(dst, src, bytes);
    return;
  }
  let i: i32 = 0;
  while (i < bytes) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    i += 1;
  }
}

function sfsComputeChecksum(sbPtr: usize): u32 {
  // FNV-1a over the 13 u32 fields preceding checksum (52 bytes)
  let h: i64 = ((0x811C as i64) << (16 as i64)) | (0x9DC5 as i64);
  let prime: i64 = 16777619 as i64;
  let mask32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
  let i: i32 = 0;
  while (i < 52) {
    let b: i64 = load<u8>(sbPtr + (i as usize)) as i64;
    h = ((h ^ b) * prime) & mask32;
    i += 1;
  }
  return h as u32;
}

@unsafe
function blkIo(blkOpFn: usize, devCtx: usize, reqPtr: usize, op: i32, lba: u32, bufPtr: usize): i32 {
  if (blkOpFn == 0 || reqPtr == 0 || bufPtr == 0) return KERR_INVAL;
  let req: SfsBlkReq = changetype<SfsBlkReq>(reqPtr);
  req.devCtx = devCtx;
  req.op = op;
  req.lba = lba;
  req.bufPtr = bufPtr;
  req.count = 1;
  return callIndirect1(blkOpFn, reqPtr);
}

@unsafe
function fsBlkRead(fs: SimpleFs, lba: u32, bufPtr: usize): i32 {
  return blkIo(fs.blkOpFn, fs.devCtx, fs.reqPtr, SFS_BLK_READ, lba, bufPtr);
}

@unsafe
function fsBlkWrite(fs: SimpleFs, lba: u32, bufPtr: usize): i32 {
  return blkIo(fs.blkOpFn, fs.devCtx, fs.reqPtr, SFS_BLK_WRITE, lba, bufPtr);
}

function inodeSlotPtr(inodesPtr: usize, ino: i32): usize {
  return inodesPtr + ((ino * sizeof(SfsInode)) as usize);
}

function inodeGetDirect(inoPtr: usize, idx: i32): u32 {
  // direct0..direct7 start at byte offset 16 inside SfsInode
  return load<u32>(inoPtr + ((16 + idx * 4) as usize));
}

function inodeSetDirect(inoPtr: usize, idx: i32, lba: u32): void {
  store<u32>(inoPtr + ((16 + idx * 4) as usize), lba);
}

function bitmapGet(bitmapPtr: usize, lba: u32): i32 {
  let byteIdx: usize = ((lba as i32) >> 3) as usize;
  let bit: i32 = (lba as i32) & 7;
  let v: i32 = load<u8>(bitmapPtr + byteIdx) as i32;
  return (v >> bit) & 1;
}

function bitmapSet(bitmapPtr: usize, lba: u32): void {
  let byteIdx: usize = ((lba as i32) >> 3) as usize;
  let bit: i32 = (lba as i32) & 7;
  let v: i32 = load<u8>(bitmapPtr + byteIdx) as i32;
  store<u8>(bitmapPtr + byteIdx, (v | (1 << bit)) as u8);
}

function bitmapClear(bitmapPtr: usize, lba: u32): void {
  let byteIdx: usize = ((lba as i32) >> 3) as usize;
  let bit: i32 = (lba as i32) & 7;
  let v: i32 = load<u8>(bitmapPtr + byteIdx) as i32;
  store<u8>(bitmapPtr + byteIdx, (v & ~(1 << bit)) as u8);
}

function allocDataBlock(fs: SimpleFs): u32 {
  let sb: SfsSuperblock = changetype<SfsSuperblock>(fs.sbPtr);
  let total: u32 = sb.totalBlocks;
  let lba: u32 = sb.dataStartLba;
  while (lba < total) {
    if (bitmapGet(fs.bitmapPtr, lba) == 0) {
      bitmapSet(fs.bitmapPtr, lba);
      if (sb.freeBlocks > (0 as u32)) {
        sb.freeBlocks = sb.freeBlocks - (1 as u32);
      }
      return lba;
    }
    lba = lba + (1 as u32);
  }
  return 0 as u32;
}

function freeDataBlock(fs: SimpleFs, lba: u32): void {
  let sb: SfsSuperblock = changetype<SfsSuperblock>(fs.sbPtr);
  if (lba < sb.dataStartLba || lba >= sb.totalBlocks) return;
  if (bitmapGet(fs.bitmapPtr, lba) != 0) {
    bitmapClear(fs.bitmapPtr, lba);
    sb.freeBlocks = sb.freeBlocks + (1 as u32);
  }
}

function normalizeName(namePtr: usize, nameLen: i32, outPtrPtr: usize, outLenPtr: usize): i32 {
  if (namePtr == 0 || nameLen <= 0) return KERR_INVAL;
  let p: usize = namePtr;
  let n: i32 = nameLen;
  if (n > 1 && load<u8>(p) == (47 as u8)) {
    p = p + (1 as usize);
    n = n - 1;
  }
  if (n <= 0 || n > SFS_MAX_NAME) return KERR_INVAL;
  let i: i32 = 0;
  while (i < n) {
    let ch: u8 = load<u8>(p + (i as usize));
    if (ch == (0 as u8) || ch == (47 as u8)) return KERR_INVAL;
    i += 1;
  }
  store<usize>(outPtrPtr, p);
  store<i32>(outLenPtr, n);
  return KERR_OK;
}

function dirNameMatches(entryPtr: usize, namePtr: usize, nameLen: i32): bool {
  let i: i32 = 0;
  while (i < SFS_MAX_NAME) {
    let eb: u8 = load<u8>(entryPtr + (4 as usize) + (i as usize));
    if (i < nameLen) {
      if (eb != load<u8>(namePtr + (i as usize))) return false;
    } else {
      if (eb != (0 as u8)) return false;
    }
    i += 1;
  }
  return true;
}

function findDirSlot(dirBufPtr: usize, namePtr: usize, nameLen: i32): i32 {
  let i: i32 = 0;
  while (i < SFS_DIR_ENTRY_CAP) {
    let entPtr: usize = dirBufPtr + ((i * sizeof(SfsDirEntry)) as usize);
    let ino: u32 = load<u32>(entPtr);
    if (ino != (0 as u32) && dirNameMatches(entPtr, namePtr, nameLen)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

export function sfsRequiredBytes(): usize {
  let hdrBytes: i32 = align8I32(sizeof(SimpleFs));
  let sbBytes: i32 = align8I32(sizeof(SfsSuperblock));
  let reqBytes: i32 = align8I32(sizeof(SfsBlkReq));
  let blkBytes: i32 = 4 * SFS_BLK_SIZE; // bitmap + inodes + dirBuf + scratch
  return (hdrBytes + sbBytes + reqBytes + blkBytes) as usize;
}

export function sfsFormatScratchBytes(): usize {
  return (align8I32(sizeof(SfsBlkReq)) + SFS_BLK_SIZE) as usize;
}

// Zero-allocation format variant using a caller-provided scratch buffer (>= sfsFormatScratchBytes()).
@unsafe
export function sfsFormatAt(scratchMem: usize, blkOpFn: usize, devCtx: usize, totalBlocks: u32): i32 {
  if (scratchMem == 0 || blkOpFn == 0) return KERR_INVAL;
  if (totalBlocks < SFS_MIN_BLOCKS || totalBlocks > SFS_MAX_BLOCKS) return KERR_INVAL;

  let reqPtr: usize = scratchMem;
  let blkBuf: usize = scratchMem + (align8I32(sizeof(SfsBlkReq)) as usize);

  // 1. Write zeroed root directory data block at LBA 3
  memZero(blkBuf, SFS_BLK_SIZE);
  let rc: i32 = blkIo(blkOpFn, devCtx, reqPtr, SFS_BLK_WRITE, SFS_DATA_START_LBA, blkBuf);
  if (rc != KERR_OK) return rc;

  // 2. Write bitmap block at LBA 1 with blocks 0..3 reserved (superblock, bitmap, inodes, root dir)
  memZero(blkBuf, SFS_BLK_SIZE);
  bitmapSet(blkBuf, 0 as u32);
  bitmapSet(blkBuf, SFS_BITMAP_LBA);
  bitmapSet(blkBuf, SFS_INODE_LBA);
  bitmapSet(blkBuf, SFS_DATA_START_LBA);
  rc = blkIo(blkOpFn, devCtx, reqPtr, SFS_BLK_WRITE, SFS_BITMAP_LBA, blkBuf);
  if (rc != KERR_OK) return rc;

  // 3. Write inode table at LBA 2 with root directory inode 0 initialized
  memZero(blkBuf, SFS_BLK_SIZE);
  let rootIno: SfsInode = changetype<SfsInode>(blkBuf);
  rootIno.ftype = SFS_TYPE_DIR;
  rootIno.size = 0 as u32;
  rootIno.blocks = 1 as u32;
  rootIno.flags = 0 as u32;
  rootIno.direct0 = SFS_DATA_START_LBA;
  rc = blkIo(blkOpFn, devCtx, reqPtr, SFS_BLK_WRITE, SFS_INODE_LBA, blkBuf);
  if (rc != KERR_OK) return rc;

  // 4. Write superblock at LBA 0
  memZero(blkBuf, SFS_BLK_SIZE);
  let sb: SfsSuperblock = changetype<SfsSuperblock>(blkBuf);
  sb.magic = SFS_MAGIC;
  sb.version = SFS_VERSION;
  sb.blockSize = SFS_BLK_SIZE as u32;
  sb.totalBlocks = totalBlocks;
  sb.inodeCount = SFS_MAX_INODES as u32;
  sb.bitmapStartLba = SFS_BITMAP_LBA;
  sb.bitmapBlocks = 1 as u32;
  sb.inodeTableStartLba = SFS_INODE_LBA;
  sb.inodeTableBlocks = 1 as u32;
  sb.dataStartLba = SFS_DATA_START_LBA;
  sb.rootDirLba = SFS_DATA_START_LBA;
  sb.freeBlocks = totalBlocks - (4 as u32);
  sb.freeInodes = (SFS_MAX_INODES - 1) as u32;
  sb.checksum = sfsComputeChecksum(blkBuf);

  return blkIo(blkOpFn, devCtx, reqPtr, SFS_BLK_WRITE, 0 as u32, blkBuf);
}

@unsafe
export function sfsFormat(blkOpFn: usize, devCtx: usize, totalBlocks: u32): i32 {
  if (blkOpFn == 0) return KERR_INVAL;
  if (totalBlocks < SFS_MIN_BLOCKS || totalBlocks > SFS_MAX_BLOCKS) return KERR_INVAL;
  let scratchMem: usize = stdScratchAlloc(sfsFormatScratchBytes() as i32);
  if (scratchMem == 0) return KERR_IO;
  return sfsFormatAt(scratchMem, blkOpFn, devCtx, totalBlocks);
}

@unsafe
export function sfsMountAt(fsMemPtr: usize, blkOpFn: usize, devCtx: usize): i32 {
  if (fsMemPtr == 0 || blkOpFn == 0) return KERR_INVAL;
  let totalBytes: i32 = sfsRequiredBytes() as i32;
  memZero(fsMemPtr, totalBytes);

  let hdrOff: usize = align8I32(sizeof(SimpleFs)) as usize;
  let sbOff: usize = hdrOff + (align8I32(sizeof(SfsSuperblock)) as usize);
  let reqOff: usize = sbOff + (align8I32(sizeof(SfsBlkReq)) as usize);
  let bitmapOff: usize = reqOff + (SFS_BLK_SIZE as usize);
  let inodesOff: usize = bitmapOff + (SFS_BLK_SIZE as usize);
  let dirOff: usize = inodesOff + (SFS_BLK_SIZE as usize);

  let fs: SimpleFs = changetype<SimpleFs>(fsMemPtr);
  fs.blkOpFn = blkOpFn;
  fs.devCtx = devCtx;
  fs.mounted = 0;
  fs.dirty = 0;
  fs.sbPtr = fsMemPtr + hdrOff;
  fs.reqPtr = fsMemPtr + sbOff;
  fs.bitmapPtr = fsMemPtr + reqOff;
  fs.inodesPtr = fsMemPtr + bitmapOff;
  fs.dirBufPtr = fsMemPtr + inodesOff;
  fs.scratchPtr = fsMemPtr + dirOff;

  // 1. Read & validate superblock (LBA 0)
  let rc: i32 = fsBlkRead(fs, 0 as u32, fs.scratchPtr);
  if (rc != KERR_OK) return rc;

  let sbDisk: SfsSuperblock = changetype<SfsSuperblock>(fs.scratchPtr);
  if (sbDisk.magic != SFS_MAGIC || sbDisk.version != SFS_VERSION) return KERR_INVAL;
  if (sbDisk.blockSize != (SFS_BLK_SIZE as u32) || sbDisk.inodeCount != (SFS_MAX_INODES as u32)) {
    return KERR_INVAL;
  }
  if (sbDisk.totalBlocks < SFS_MIN_BLOCKS || sbDisk.totalBlocks > SFS_MAX_BLOCKS) {
    return KERR_INVAL;
  }
  if (
    sbDisk.bitmapStartLba != SFS_BITMAP_LBA ||
    sbDisk.bitmapBlocks != (1 as u32) ||
    sbDisk.inodeTableStartLba != SFS_INODE_LBA ||
    sbDisk.inodeTableBlocks != (1 as u32) ||
    sbDisk.dataStartLba != SFS_DATA_START_LBA
  ) {
    return KERR_INVAL;
  }
  let expectedCsum: u32 = sfsComputeChecksum(fs.scratchPtr);
  if (sbDisk.checksum != expectedCsum) return KERR_INVAL;

  memCopy(fs.sbPtr, fs.scratchPtr, sizeof(SfsSuperblock));
  let sb: SfsSuperblock = changetype<SfsSuperblock>(fs.sbPtr);

  // 2. Load allocation bitmap & inode table
  rc = fsBlkRead(fs, sb.bitmapStartLba, fs.bitmapPtr);
  if (rc != KERR_OK) return rc;

  rc = fsBlkRead(fs, sb.inodeTableStartLba, fs.inodesPtr);
  if (rc != KERR_OK) return rc;

  // 3. Validate root inode 0 and load root directory block
  let rootIno: SfsInode = changetype<SfsInode>(fs.inodesPtr);
  if (rootIno.ftype != SFS_TYPE_DIR) return KERR_INVAL;
  if (rootIno.direct0 < sb.dataStartLba || rootIno.direct0 >= sb.totalBlocks) return KERR_INVAL;

  rc = fsBlkRead(fs, rootIno.direct0, fs.dirBufPtr);
  if (rc != KERR_OK) return rc;

  fs.mounted = 1;
  fs.dirty = 0;
  return KERR_OK;
}

@unsafe
export function sfsCreate(fsPtr: usize, namePtr: usize, nameLen: i32, ftype: i32): i32 {
  if (fsPtr == 0) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;
  if (ftype != SFS_TYPE_FILE && ftype != SFS_TYPE_DIR) return KERR_INVAL;
  if (namePtr == 0 || nameLen <= 0) return KERR_INVAL;
  if (nameLen == 1 && load<u8>(namePtr) == (47 as u8)) return KERR_EXIST;

  let sb: SfsSuperblock = changetype<SfsSuperblock>(fs.sbPtr);
  // Use scratchPtr temporarily for normalized slice out-params (16 bytes, no &localScalar)
  let outNormPtr: usize = fs.scratchPtr;
  let outNormLen: usize = fs.scratchPtr + (8 as usize);
  if (normalizeName(namePtr, nameLen, outNormPtr, outNormLen) != KERR_OK) {
    return KERR_INVAL;
  }
  let cleanPtr: usize = load<usize>(outNormPtr);
  let cleanLen: i32 = load<i32>(outNormLen);

  if (findDirSlot(fs.dirBufPtr, cleanPtr, cleanLen) >= 0) {
    return KERR_EXIST;
  }

  // Find free inode in 1..SFS_MAX_INODES-1
  let freeIno: i32 = -1;
  let i: i32 = 1;
  while (i < SFS_MAX_INODES) {
    let inoPtr: usize = inodeSlotPtr(fs.inodesPtr, i);
    let inoObj: SfsInode = changetype<SfsInode>(inoPtr);
    if (inoObj.ftype == SFS_TYPE_FREE) {
      freeIno = i;
      break;
    }
    i += 1;
  }
  if (freeIno < 1) return KERR_NOSPC;

  // Find free directory entry slot
  let freeSlot: i32 = -1;
  let d: i32 = 0;
  while (d < SFS_DIR_ENTRY_CAP) {
    let entPtr: usize = fs.dirBufPtr + ((d * sizeof(SfsDirEntry)) as usize);
    if (load<u32>(entPtr) == (0 as u32)) {
      freeSlot = d;
      break;
    }
    d += 1;
  }
  if (freeSlot < 0) return KERR_NOSPC;

  // Initialize inode
  let newInoPtr: usize = inodeSlotPtr(fs.inodesPtr, freeIno);
  memZero(newInoPtr, sizeof(SfsInode));
  let newIno: SfsInode = changetype<SfsInode>(newInoPtr);
  newIno.ftype = ftype;
  newIno.size = 0 as u32;
  newIno.blocks = 0 as u32;

  // Populate directory entry
  let entPtr: usize = fs.dirBufPtr + ((freeSlot * sizeof(SfsDirEntry)) as usize);
  memZero(entPtr, sizeof(SfsDirEntry));
  store<u32>(entPtr, freeIno as u32);
  sfsSafeCopy(entPtr + (4 as usize), cleanPtr, cleanLen);

  if (sb.freeInodes > (0 as u32)) {
    sb.freeInodes = sb.freeInodes - (1 as u32);
  }
  let rootIno: SfsInode = changetype<SfsInode>(fs.inodesPtr);
  rootIno.size = rootIno.size + (sizeof(SfsDirEntry) as u32);
  fs.dirty = 1;
  return freeIno;
}

@unsafe
export function sfsLookup(fsPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (fsPtr == 0) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;
  if (namePtr == 0 || nameLen <= 0) return KERR_NOENT;
  if (nameLen == 1 && load<u8>(namePtr) == (47 as u8)) return 0;

  let outNormPtr: usize = fs.scratchPtr;
  let outNormLen: usize = fs.scratchPtr + (8 as usize);
  if (normalizeName(namePtr, nameLen, outNormPtr, outNormLen) != KERR_OK) {
    return KERR_NOENT;
  }

  let slot: i32 = findDirSlot(fs.dirBufPtr, load<usize>(outNormPtr), load<i32>(outNormLen));
  if (slot < 0) return KERR_NOENT;
  let entPtr: usize = fs.dirBufPtr + ((slot * sizeof(SfsDirEntry)) as usize);
  return load<u32>(entPtr) as i32;
}

@unsafe
export function sfsWrite(fsPtr: usize, ino: i32, offset: u32, dataPtr: usize, len: i32): i32 {
  if (fsPtr == 0 || ino < 1 || ino >= SFS_MAX_INODES || len < 0) return KERR_INVAL;
  if (len > 0 && dataPtr == 0) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;

  let inoPtr: usize = inodeSlotPtr(fs.inodesPtr, ino);
  let inode: SfsInode = changetype<SfsInode>(inoPtr);
  if (inode.ftype == SFS_TYPE_FREE) return KERR_NOENT;
  if (inode.ftype != SFS_TYPE_FILE) return KERR_INVAL;
  if (len == 0) return 0;

  let mask32: i64 = ((1 as i64) << 32) - (1 as i64);
  let maxBytes: i64 = (SFS_DIRECT_BLOCKS * SFS_BLK_SIZE) as i64;
  let off64: i64 = (offset as i64) & mask32;
  if (off64 >= maxBytes) return KERR_NOSPC;

  let remainMax: i64 = maxBytes - off64;
  let targetLen: i32 = (len as i64) <= remainMax ? len : (remainMax as i32);
  let written: i32 = 0;

  while (written < targetLen) {
    let curOff: i64 = off64 + (written as i64);
    let blkIdx: i32 = (curOff / (SFS_BLK_SIZE as i64)) as i32;
    let inBlkOff: i32 = (curOff % (SFS_BLK_SIZE as i64)) as i32;
    let spaceInBlk: i32 = SFS_BLK_SIZE - inBlkOff;
    let chunk: i32 = (targetLen - written) < spaceInBlk ? (targetLen - written) : spaceInBlk;

    let lba: u32 = inodeGetDirect(inoPtr, blkIdx);
    if (lba == (0 as u32)) {
      lba = allocDataBlock(fs);
      if (lba == (0 as u32)) {
        return written > 0 ? written : KERR_NOSPC;
      }
      inodeSetDirect(inoPtr, blkIdx, lba);
      inode.blocks = inode.blocks + (1 as u32);
      if (inBlkOff != 0 || chunk < SFS_BLK_SIZE) {
        memZero(fs.scratchPtr, SFS_BLK_SIZE);
      }
    } else if (inBlkOff != 0 || chunk < SFS_BLK_SIZE) {
      let rc: i32 = fsBlkRead(fs, lba, fs.scratchPtr);
      if (rc != KERR_OK) {
        return written > 0 ? written : rc;
      }
    }

    sfsSafeCopy(fs.scratchPtr + (inBlkOff as usize), dataPtr + (written as usize), chunk);
    let wrc: i32 = fsBlkWrite(fs, lba, fs.scratchPtr);
    if (wrc != KERR_OK) {
      return written > 0 ? written : wrc;
    }

    written += chunk;
  }

  let endPos: i64 = off64 + (written as i64);
  let curSize: i64 = (inode.size as i64) & mask32;
  if (endPos > curSize) {
    inode.size = endPos as u32;
  }
  fs.dirty = 1;
  return written;
}

@unsafe
export function sfsRead(fsPtr: usize, ino: i32, offset: u32, outPtr: usize, len: i32): i32 {
  if (fsPtr == 0 || ino < 1 || ino >= SFS_MAX_INODES || len < 0) return KERR_INVAL;
  if (len > 0 && outPtr == 0) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;

  let inoPtr: usize = inodeSlotPtr(fs.inodesPtr, ino);
  let inode: SfsInode = changetype<SfsInode>(inoPtr);
  if (inode.ftype == SFS_TYPE_FREE) return KERR_NOENT;
  if (inode.ftype != SFS_TYPE_FILE) return KERR_INVAL;
  if (len == 0) return 0;

  let mask32: i64 = ((1 as i64) << 32) - (1 as i64);
  let off64: i64 = (offset as i64) & mask32;
  let size64: i64 = (inode.size as i64) & mask32;
  if (off64 >= size64) return 0;

  let avail64: i64 = size64 - off64;
  let toRead: i32 = (len as i64) < avail64 ? len : (avail64 as i32);
  let readTotal: i32 = 0;

  while (readTotal < toRead) {
    let curOff: i64 = off64 + (readTotal as i64);
    let blkIdx: i32 = (curOff / (SFS_BLK_SIZE as i64)) as i32;
    if (blkIdx >= SFS_DIRECT_BLOCKS) break;
    let inBlkOff: i32 = (curOff % (SFS_BLK_SIZE as i64)) as i32;
    let availInBlk: i32 = SFS_BLK_SIZE - inBlkOff;
    let chunk: i32 = (toRead - readTotal) < availInBlk ? (toRead - readTotal) : availInBlk;

    let lba: u32 = inodeGetDirect(inoPtr, blkIdx);
    if (lba == (0 as u32)) {
      memZero(outPtr + (readTotal as usize), chunk);
    } else {
      let rc: i32 = fsBlkRead(fs, lba, fs.scratchPtr);
      if (rc != KERR_OK) {
        return readTotal > 0 ? readTotal : rc;
      }
      sfsSafeCopy(outPtr + (readTotal as usize), fs.scratchPtr + (inBlkOff as usize), chunk);
    }

    readTotal += chunk;
  }

  return readTotal;
}

export function sfsStat(fsPtr: usize, ino: i32, outSizePtr: usize, outTypePtr: usize): i32 {
  if (fsPtr == 0 || ino < 0 || ino >= SFS_MAX_INODES) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;

  let inoPtr: usize = inodeSlotPtr(fs.inodesPtr, ino);
  let inode: SfsInode = changetype<SfsInode>(inoPtr);
  if (inode.ftype == SFS_TYPE_FREE) return KERR_NOENT;

  if (outSizePtr != 0) store<u32>(outSizePtr, inode.size);
  if (outTypePtr != 0) store<i32>(outTypePtr, inode.ftype);
  return KERR_OK;
}

@unsafe
export function sfsUnlink(fsPtr: usize, namePtr: usize, nameLen: i32): i32 {
  if (fsPtr == 0) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;
  if (namePtr == 0 || nameLen <= 0) return KERR_INVAL;
  if (nameLen == 1 && load<u8>(namePtr) == (47 as u8)) return KERR_INVAL;

  let outNormPtr: usize = fs.scratchPtr;
  let outNormLen: usize = fs.scratchPtr + (8 as usize);
  if (normalizeName(namePtr, nameLen, outNormPtr, outNormLen) != KERR_OK) {
    return KERR_NOENT;
  }

  let slot: i32 = findDirSlot(fs.dirBufPtr, load<usize>(outNormPtr), load<i32>(outNormLen));
  if (slot < 0) return KERR_NOENT;

  let entPtr: usize = fs.dirBufPtr + ((slot * sizeof(SfsDirEntry)) as usize);
  let ino: i32 = load<u32>(entPtr) as i32;
  if (ino < 1 || ino >= SFS_MAX_INODES) return KERR_INVAL;

  let inoPtr: usize = inodeSlotPtr(fs.inodesPtr, ino);
  let b: i32 = 0;
  while (b < SFS_DIRECT_BLOCKS) {
    let lba: u32 = inodeGetDirect(inoPtr, b);
    if (lba != (0 as u32)) {
      freeDataBlock(fs, lba);
    }
    b += 1;
  }

  memZero(inoPtr, sizeof(SfsInode));
  memZero(entPtr, sizeof(SfsDirEntry));

  let sb: SfsSuperblock = changetype<SfsSuperblock>(fs.sbPtr);
  sb.freeInodes = sb.freeInodes + (1 as u32);
  let rootIno: SfsInode = changetype<SfsInode>(fs.inodesPtr);
  if (rootIno.size >= (sizeof(SfsDirEntry) as u32)) {
    rootIno.size = rootIno.size - (sizeof(SfsDirEntry) as u32);
  }
  fs.dirty = 1;
  return KERR_OK;
}

@unsafe
export function sfsSync(fsPtr: usize): i32 {
  if (fsPtr == 0) return KERR_INVAL;
  let fs: SimpleFs = changetype<SimpleFs>(fsPtr);
  if (fs.mounted == 0) return KERR_INVAL;

  let sb: SfsSuperblock = changetype<SfsSuperblock>(fs.sbPtr);
  let rootIno: SfsInode = changetype<SfsInode>(fs.inodesPtr);

  // 1. Flush root directory block
  let rc: i32 = fsBlkWrite(fs, rootIno.direct0, fs.dirBufPtr);
  if (rc != KERR_OK) return rc;

  // 2. Flush allocation bitmap block
  rc = fsBlkWrite(fs, sb.bitmapStartLba, fs.bitmapPtr);
  if (rc != KERR_OK) return rc;

  // 3. Flush inode table block
  rc = fsBlkWrite(fs, sb.inodeTableStartLba, fs.inodesPtr);
  if (rc != KERR_OK) return rc;

  // 4. Recompute checksum and flush superblock block
  sb.checksum = sfsComputeChecksum(fs.sbPtr);
  memZero(fs.scratchPtr, SFS_BLK_SIZE);
  memCopy(fs.scratchPtr, fs.sbPtr, sizeof(SfsSuperblock));
  rc = fsBlkWrite(fs, 0 as u32, fs.scratchPtr);
  if (rc != KERR_OK) return rc;

  fs.dirty = 0;
  return KERR_OK;
}
