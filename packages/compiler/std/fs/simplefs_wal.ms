// SPDX-License-Identifier: AGPL-3.0-or-later
// SimpleFS Write-Ahead Journal (WAL1) — Zero-Alloc Placement Runtime.
// Architecture-neutral across x86_64, AArch64, RISC-V32, and WASM via callIndirect1(blkOpFn, reqPtr).
import {
  SFS_BLK_READ,
  SFS_BLK_SIZE,
  SFS_BLK_WRITE,
  SfsBlkReq,
} from "./simplefs";
import {
  KERR_BUSY,
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
  memCopy,
  memZero,
} from "../sys/core/types";

export const WAL_MAGIC: u32 = 0x57414C31 as u32; // "WAL1"
export const WAL_VERSION: u32 = 1 as u32;
export const WAL_MAX_ENTRIES: i32 = 16;

export const WAL_STATE_EMPTY: u32 = 0 as u32;
export const WAL_STATE_ACTIVE: u32 = 1 as u32;
export const WAL_STATE_COMMITTED: u32 = 2 as u32;

// On-disk WAL header stored at block `journalStartLba + 0` (24 bytes),
// immediately followed in the header block by `WAL_MAX_ENTRIES` u32 target LBAs.
export struct WalHeader {
  magic: u32;
  version: u32;
  txSeq: u32;
  state: u32;
  entryCount: u32;
  checksum: u32;
}

// Placement-allocated SimpleFS Write-Ahead Journal runtime handle.
export struct SimpleFsWal {
  blkOpFn: usize;
  devCtx: usize;
  journalStartLba: u32;
  activeTx: i32;
  txSeq: u32;
  hdrBufPtr: usize;
  dataBufPtr: usize;
  reqPtr: usize;
}

function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

// Guard unaligned copies so baremetal AArch64 with MMU off never triggers alignment faults.
@no_alloc
function walSafeCopy(dst: usize, src: usize, bytes: i32): void {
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

function walTargetLbaPtr(hdrBufPtr: usize, idx: i32): usize {
  return hdrBufPtr + (sizeof(WalHeader) as usize) + ((idx * 4) as usize);
}

function walGetTargetLba(hdrBufPtr: usize, idx: i32): u32 {
  return load<u32>(walTargetLbaPtr(hdrBufPtr, idx));
}

function walSetTargetLba(hdrBufPtr: usize, idx: i32, targetLba: u32): void {
  store<u32>(walTargetLbaPtr(hdrBufPtr, idx), targetLba);
}

// 32-bit FNV-1a checksum over WalHeader fields (excluding `checksum` at bytes 20..23)
// plus all `WAL_MAX_ENTRIES` target LBA entries.
function walComputeChecksum(hdrBufPtr: usize): u32 {
  let h: i64 = ((0x811C as i64) << (16 as i64)) | (0x9DC5 as i64);
  let prime: i64 = 16777619 as i64;
  let mask32: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
  let totalBytes: i32 = sizeof(WalHeader) + WAL_MAX_ENTRIES * 4;
  let i: i32 = 0;
  while (i < totalBytes) {
    if (i < 20 || i >= 24) {
      let b: i64 = load<u8>(hdrBufPtr + (i as usize)) as i64;
      h = ((h ^ b) * prime) & mask32;
    }
    i += 1;
  }
  return h as u32;
}

@unsafe
function walBlkIo(wal: SimpleFsWal, op: i32, lba: u32, bufPtr: usize): i32 {
  if (wal.blkOpFn == 0 || wal.reqPtr == 0 || bufPtr == 0) return KERR_INVAL;
  let req: SfsBlkReq = changetype<SfsBlkReq>(wal.reqPtr);
  req.devCtx = wal.devCtx;
  req.op = op;
  req.lba = lba;
  req.bufPtr = bufPtr;
  req.count = 1;
  return callIndirect1(wal.blkOpFn, wal.reqPtr);
}

@unsafe
function walWriteEmptyHeader(wal: SimpleFsWal, txSeq: u32): i32 {
  memZero(wal.hdrBufPtr, SFS_BLK_SIZE);
  let hdr: WalHeader = changetype<WalHeader>(wal.hdrBufPtr);
  hdr.magic = WAL_MAGIC;
  hdr.version = WAL_VERSION;
  hdr.txSeq = txSeq;
  hdr.state = WAL_STATE_EMPTY;
  hdr.entryCount = 0 as u32;
  hdr.checksum = walComputeChecksum(wal.hdrBufPtr);
  return walBlkIo(wal, SFS_BLK_WRITE, wal.journalStartLba, wal.hdrBufPtr);
}

@unsafe
function walReplayEntries(wal: SimpleFsWal, count: i32): i32 {
  let i: i32 = 0;
  while (i < count) {
    let targetLba: u32 = walGetTargetLba(wal.hdrBufPtr, i);
    let redoLba: u32 = wal.journalStartLba + (1 as u32) + (i as u32);
    let rc: i32 = walBlkIo(wal, SFS_BLK_READ, redoLba, wal.dataBufPtr);
    if (rc != KERR_OK) return rc;
    rc = walBlkIo(wal, SFS_BLK_WRITE, targetLba, wal.dataBufPtr);
    if (rc != KERR_OK) return rc;
    i += 1;
  }
  return KERR_OK;
}

export function walRequiredBytes(): usize {
  let walBytes: i32 = align8I32(sizeof(SimpleFsWal));
  let reqBytes: i32 = align8I32(sizeof(SfsBlkReq));
  let blkBytes: i32 = 2 * SFS_BLK_SIZE; // hdrBuf + dataBuf
  return (walBytes + reqBytes + blkBytes) as usize;
}

@unsafe
export function walInitAt(memPtr: usize, blkOpFn: usize, devCtx: usize, journalStartLba: u32): i32 {
  if (memPtr == 0 || blkOpFn == 0) return KERR_INVAL;
  let totalBytes: i32 = walRequiredBytes() as i32;
  memZero(memPtr, totalBytes);

  let walOff: usize = align8I32(sizeof(SimpleFsWal)) as usize;
  let reqOff: usize = walOff + (align8I32(sizeof(SfsBlkReq)) as usize);
  let hdrOff: usize = reqOff + (SFS_BLK_SIZE as usize);

  let wal: SimpleFsWal = changetype<SimpleFsWal>(memPtr);
  wal.blkOpFn = blkOpFn;
  wal.devCtx = devCtx;
  wal.journalStartLba = journalStartLba;
  wal.activeTx = 0;
  wal.txSeq = 0 as u32;
  wal.reqPtr = memPtr + walOff;
  wal.hdrBufPtr = memPtr + reqOff;
  wal.dataBufPtr = memPtr + hdrOff;
  return KERR_OK;
}

@unsafe
export function walFormat(walPtr: usize): i32 {
  if (walPtr == 0) return KERR_INVAL;
  let wal: SimpleFsWal = changetype<SimpleFsWal>(walPtr);
  if (wal.blkOpFn == 0 || wal.hdrBufPtr == 0 || wal.reqPtr == 0) return KERR_INVAL;

  let rc: i32 = walWriteEmptyHeader(wal, 0 as u32);
  if (rc != KERR_OK) return rc;

  wal.activeTx = 0;
  wal.txSeq = 0 as u32;
  return KERR_OK;
}

@unsafe
export function walBeginTx(walPtr: usize): i32 {
  if (walPtr == 0) return KERR_INVAL;
  let wal: SimpleFsWal = changetype<SimpleFsWal>(walPtr);
  if (wal.blkOpFn == 0 || wal.hdrBufPtr == 0 || wal.reqPtr == 0) return KERR_INVAL;
  if (wal.activeTx != 0) return KERR_BUSY;

  let nextSeq: u32 = wal.txSeq + (1 as u32);
  memZero(wal.hdrBufPtr, SFS_BLK_SIZE);
  let hdr: WalHeader = changetype<WalHeader>(wal.hdrBufPtr);
  hdr.magic = WAL_MAGIC;
  hdr.version = WAL_VERSION;
  hdr.txSeq = nextSeq;
  hdr.state = WAL_STATE_ACTIVE;
  hdr.entryCount = 0 as u32;
  hdr.checksum = walComputeChecksum(wal.hdrBufPtr);

  let rc: i32 = walBlkIo(wal, SFS_BLK_WRITE, wal.journalStartLba, wal.hdrBufPtr);
  if (rc != KERR_OK) return rc;

  wal.txSeq = nextSeq;
  wal.activeTx = 1;
  return KERR_OK;
}

@unsafe
export function walLogBlock(walPtr: usize, targetLba: u32, dataPtr: usize): i32 {
  if (walPtr == 0 || dataPtr == 0) return KERR_INVAL;
  let wal: SimpleFsWal = changetype<SimpleFsWal>(walPtr);
  if (wal.blkOpFn == 0 || wal.hdrBufPtr == 0 || wal.dataBufPtr == 0 || wal.reqPtr == 0) {
    return KERR_INVAL;
  }
  if (wal.activeTx == 0) return KERR_INVAL;

  let hdr: WalHeader = changetype<WalHeader>(wal.hdrBufPtr);
  if (hdr.state != WAL_STATE_ACTIVE) return KERR_INVAL;

  let slot: i32 = hdr.entryCount as i32;
  if (slot < 0 || slot >= WAL_MAX_ENTRIES) return KERR_NOSPC;

  walSafeCopy(wal.dataBufPtr, dataPtr, SFS_BLK_SIZE);
  let redoLba: u32 = wal.journalStartLba + (1 as u32) + (slot as u32);
  let rc: i32 = walBlkIo(wal, SFS_BLK_WRITE, redoLba, wal.dataBufPtr);
  if (rc != KERR_OK) return rc;

  walSetTargetLba(wal.hdrBufPtr, slot, targetLba);
  hdr.entryCount = (slot + 1) as u32;
  return KERR_OK;
}

@unsafe
export function walCommitTx(walPtr: usize): i32 {
  if (walPtr == 0) return KERR_INVAL;
  let wal: SimpleFsWal = changetype<SimpleFsWal>(walPtr);
  if (wal.blkOpFn == 0 || wal.hdrBufPtr == 0 || wal.reqPtr == 0) return KERR_INVAL;
  if (wal.activeTx == 0) return KERR_INVAL;

  let hdr: WalHeader = changetype<WalHeader>(wal.hdrBufPtr);
  if (hdr.state != WAL_STATE_ACTIVE) return KERR_INVAL;

  hdr.magic = WAL_MAGIC;
  hdr.version = WAL_VERSION;
  hdr.txSeq = wal.txSeq;
  hdr.state = WAL_STATE_COMMITTED;
  hdr.checksum = walComputeChecksum(wal.hdrBufPtr);

  return walBlkIo(wal, SFS_BLK_WRITE, wal.journalStartLba, wal.hdrBufPtr);
}

@unsafe
export function walCheckpoint(walPtr: usize): i32 {
  if (walPtr == 0) return KERR_INVAL;
  let wal: SimpleFsWal = changetype<SimpleFsWal>(walPtr);
  if (wal.blkOpFn == 0 || wal.hdrBufPtr == 0 || wal.dataBufPtr == 0 || wal.reqPtr == 0) {
    return KERR_INVAL;
  }

  let hdr: WalHeader = changetype<WalHeader>(wal.hdrBufPtr);
  if (hdr.state == WAL_STATE_EMPTY) {
    wal.activeTx = 0;
    return KERR_OK;
  }
  if (hdr.state != WAL_STATE_COMMITTED) return KERR_INVAL;
  if ((hdr.entryCount as i32) < 0 || hdr.entryCount > (WAL_MAX_ENTRIES as u32)) {
    return KERR_INVAL;
  }

  let count: i32 = hdr.entryCount as i32;
  let seq: u32 = hdr.txSeq;
  let rc: i32 = walReplayEntries(wal, count);
  if (rc != KERR_OK) return rc;

  rc = walWriteEmptyHeader(wal, seq);
  if (rc != KERR_OK) return rc;

  wal.activeTx = 0;
  return KERR_OK;
}

@unsafe
export function walRecover(walPtr: usize): i32 {
  if (walPtr == 0) return KERR_INVAL;
  let wal: SimpleFsWal = changetype<SimpleFsWal>(walPtr);
  if (wal.blkOpFn == 0 || wal.hdrBufPtr == 0 || wal.dataBufPtr == 0 || wal.reqPtr == 0) {
    return KERR_INVAL;
  }

  let rc: i32 = walBlkIo(wal, SFS_BLK_READ, wal.journalStartLba, wal.hdrBufPtr);
  if (rc != KERR_OK) return rc;

  let hdr: WalHeader = changetype<WalHeader>(wal.hdrBufPtr);
  if (hdr.magic != WAL_MAGIC || hdr.version != WAL_VERSION) return KERR_INVAL;
  if ((hdr.entryCount as i32) < 0 || hdr.entryCount > (WAL_MAX_ENTRIES as u32)) {
    return KERR_INVAL;
  }

  if (hdr.state == WAL_STATE_EMPTY) {
    wal.txSeq = hdr.txSeq;
    wal.activeTx = 0;
    return 0;
  }

  let expectedCsum: u32 = walComputeChecksum(wal.hdrBufPtr);
  if (hdr.checksum != expectedCsum) {
    if (hdr.state == WAL_STATE_COMMITTED) {
      return KERR_INVAL;
    }
    if (hdr.state == WAL_STATE_ACTIVE) {
      let seq: u32 = hdr.txSeq;
      let wrc: i32 = walWriteEmptyHeader(wal, seq);
      if (wrc != KERR_OK) return wrc;
      wal.txSeq = seq;
      wal.activeTx = 0;
      return 0;
    }
    return KERR_INVAL;
  }

  if (hdr.state == WAL_STATE_ACTIVE) {
    let seq: u32 = hdr.txSeq;
    let wrc: i32 = walWriteEmptyHeader(wal, seq);
    if (wrc != KERR_OK) return wrc;
    wal.txSeq = seq;
    wal.activeTx = 0;
    return 0;
  }

  if (hdr.state == WAL_STATE_COMMITTED) {
    let count: i32 = hdr.entryCount as i32;
    let seq: u32 = hdr.txSeq;
    rc = walReplayEntries(wal, count);
    if (rc != KERR_OK) return rc;

    rc = walWriteEmptyHeader(wal, seq);
    if (rc != KERR_OK) return rc;

    wal.txSeq = seq;
    wal.activeTx = 0;
    return count;
  }

  return KERR_INVAL;
}
