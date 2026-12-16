// SPDX-License-Identifier: AGPL-3.0-or-later
// User-Space Architecture-Neutral Filesystem Server.
// Communicates strictly via CSpace capabilities (Endpoint, Vmo) with zero stdAlloc in hot paths
// and optional block-level persistence via blk_server over Endpoint + shared Vmo.
import {
  CAP_HANDLE_INVALID,
  KERR_BADCAP,
  KERR_EXIST,
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_NOTSUP,
  KERR_OK,
  KERR_PERM,
  memCopy,
  memZero,
} from "../core/types";
import {
  CAP_READ,
  CAP_SEND,
  CAP_RECV,
  CAP_WRITE,
} from "../cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_VMO,
  capObjGet,
} from "../cap/objects";
import {
  CapSlot,
  cspaceDelete,
  cspaceLastErr,
  cspaceSlotPtr,
} from "../cap/cspace";
import {
  Vmo,
  vmoRead,
  vmoWrite,
} from "../mm/vmo";
import {
  IpcMessage,
  ipcCall,
  ipcRecv,
  ipcReply,
} from "../micro/ipc";
import {
  MicroThread,
  TH_BLOCK_RECV,
  TH_BLOCK_SEND,
  microSchedThreadPtr,
} from "../micro/sched";
import { registryRegister } from "../config/registry";

export const FS_OP_OPEN: i64 = 1;
export const FS_OP_READ: i64 = 2;
export const FS_OP_WRITE: i64 = 3;
export const FS_OP_CLOSE: i64 = 4;
export const FS_OP_STAT: i64 = 5;
export const FS_OP_FLUSH_BLK: i64 = 6;
export const FS_OP_LOAD_BLK: i64 = 7;

export const FS_O_CREAT: i64 = 1;
export const FS_O_TRUNC: i64 = 2;
export const FS_O_RDONLY: i64 = 4;
export const FS_O_WRONLY: i64 = 8;
export const FS_O_RDWR: i64 = 12;

export const FS_MAX_FILES: i32 = 32;
export const FS_MAX_FDS: i32 = 32;
export const FS_MAX_NAME_LEN: i32 = 64;
export const FS_FILE_BLOCK_BYTES: i32 = 4096;

const FS_BLK_MAGIC: i32 = 0x4D534653; // "MSFS"
const FS_BLK_VERSION: i32 = 1;
const FS_BLK_HDR_BYTES: i32 = 4096;
const FS_BLK_SECTOR_BYTES: i32 = 512;
const FS_BLK_REC_BYTES: i32 = 80; // 16-byte meta + 64-byte name

const BLK_IPC_READ: i64 = 1;
const BLK_IPC_WRITE: i64 = 2;

export struct FsFileEntry {
  used: i32;
  openCount: i32;
  size: i32;
  nameLen: i32;
  mode: i32;
  dirty: i32;
  inodeId: i32;
  dataOffset: i32;
}

export struct FsFdEntry {
  used: i32;
  fileIdx: i32;
  flags: i32;
  cursor: i32;
  ownerTid: i32;
  _pad0: i32;
}

export struct FsServer {
  cspacePtr: usize;
  objTblPtr: usize;
  regPtr: usize;
  epHandle: i32;
  blkEpHandle: i32;
  blkVmoHandle: i32;
  blkStartSector: i64;
  filesPtr: usize;
  namesPtr: usize;
  fdsPtr: usize;
  dataPtr: usize;
  fileCount: i32;
  nextInodeId: i32;
  reqCount: i32;
  errCount: i32;
  pendingClientTid: i32;
  pendingIsLoad: i32;
  pendingBytes: i32;
  _pad0: i32;
  // Inline scratch IpcMessage buffers (96 bytes each = 12 * i64)
  rxMsg0: i64; rxMsg1: i64; rxMsg2: i64; rxMsg3: i64;
  rxMsg4: i64; rxMsg5: i64; rxMsg6: i64; rxMsg7: i64;
  rxMsg8: i64; rxMsg9: i64; rxMsg10: i64; rxMsg11: i64;
  txMsg0: i64; txMsg1: i64; txMsg2: i64; txMsg3: i64;
  txMsg4: i64; txMsg5: i64; txMsg6: i64; txMsg7: i64;
  txMsg8: i64; txMsg9: i64; txMsg10: i64; txMsg11: i64;
  blkReq0: i64; blkReq1: i64; blkReq2: i64; blkReq3: i64;
  blkReq4: i64; blkReq5: i64; blkReq6: i64; blkReq7: i64;
  blkReq8: i64; blkReq9: i64; blkReq10: i64; blkReq11: i64;
  blkRep0: i64; blkRep1: i64; blkRep2: i64; blkRep3: i64;
  blkRep4: i64; blkRep5: i64; blkRep6: i64; blkRep7: i64;
  blkRep8: i64; blkRep9: i64; blkRep10: i64; blkRep11: i64;
  // 64-byte scratch name buffer (8 * i64)
  nameTmp0: i64; nameTmp1: i64; nameTmp2: i64; nameTmp3: i64;
  nameTmp4: i64; nameTmp5: i64; nameTmp6: i64; nameTmp7: i64;
}

export fn fsServerRequiredBytes(): i32 {
  return (
    sizeof(FsServer) +
    FS_MAX_FILES * sizeof(FsFileEntry) +
    FS_MAX_FILES * FS_MAX_NAME_LEN +
    FS_MAX_FDS * sizeof(FsFdEntry) +
    FS_MAX_FILES * FS_FILE_BLOCK_BYTES
  );
}

@no_alloc
function capErr(csPtr: usize): i32 {
  if (csPtr == 0) return KERR_BADCAP;
  let err: i32 = cspaceLastErr(csPtr);
  return err < 0 ? err : KERR_BADCAP;
}

@no_alloc
function resolveVmoCap(
  csPtr: usize,
  objTblPtr: usize,
  capHandle: i32,
  reqRights: i32,
  outErr: ptr<i32>
): usize {
  let slotPtr: usize = cspaceSlotPtr(csPtr, capHandle, reqRights);
  if (slotPtr == 0) {
    outErr[0] = capErr(csPtr);
    return 0 as usize;
  }
  let slot: CapSlot = changetype<CapSlot>(slotPtr);
  if (slot.objKind != CAP_OBJ_VMO) {
    outErr[0] = KERR_BADCAP;
    return 0 as usize;
  }
  let vmoPtr: usize = capObjGet(objTblPtr, slot.objId, CAP_OBJ_VMO);
  if (vmoPtr == 0) {
    outErr[0] = KERR_NOENT;
    return 0 as usize;
  }
  outErr[0] = KERR_OK;
  return vmoPtr;
}

@no_alloc
function resolveEpCap(
  csPtr: usize,
  objTblPtr: usize,
  capHandle: i32,
  reqRights: i32,
  outErr: ptr<i32>
): usize {
  let slotPtr: usize = cspaceSlotPtr(csPtr, capHandle, reqRights);
  if (slotPtr == 0) {
    outErr[0] = capErr(csPtr);
    return 0 as usize;
  }
  let slot: CapSlot = changetype<CapSlot>(slotPtr);
  if (slot.objKind != CAP_OBJ_ENDPOINT) {
    outErr[0] = KERR_BADCAP;
    return 0 as usize;
  }
  let epPtr: usize = capObjGet(objTblPtr, slot.objId, CAP_OBJ_ENDPOINT);
  if (epPtr == 0) {
    outErr[0] = KERR_NOENT;
    return 0 as usize;
  }
  outErr[0] = KERR_OK;
  return epPtr;
}

@no_alloc
function cleanupReceivedCaps(csPtr: usize, msgPtr: usize): void {
  if (csPtr == 0 || msgPtr == 0) return;
  let m: IpcMessage = changetype<IpcMessage>(msgPtr);
  if (m.capCount > 0 && m.cap0 >= 0) cspaceDelete(csPtr, m.cap0);
  if (m.capCount > 1 && m.cap1 >= 0) cspaceDelete(csPtr, m.cap1);
  if (m.capCount > 2 && m.cap2 >= 0) cspaceDelete(csPtr, m.cap2);
  if (m.capCount > 3 && m.cap3 >= 0) cspaceDelete(csPtr, m.cap3);
}

@no_alloc
function fsFileAt(srv: FsServer, idx: i32): FsFileEntry {
  return changetype<FsFileEntry>(srv.filesPtr + ((idx * sizeof(FsFileEntry)) as usize));
}

@no_alloc
function fsFileNamePtr(srv: FsServer, idx: i32): usize {
  return srv.namesPtr + ((idx * FS_MAX_NAME_LEN) as usize);
}

@no_alloc
function fsFdAt(srv: FsServer, fd: i32): FsFdEntry {
  return changetype<FsFdEntry>(srv.fdsPtr + ((fd * sizeof(FsFdEntry)) as usize));
}

@no_alloc
function fsFileDataPtr(srv: FsServer, f: FsFileEntry): usize {
  return srv.dataPtr + (f.dataOffset as usize);
}

@no_alloc
function namesEqual(aPtr: usize, bPtr: usize, len: i32): bool {
  if (aPtr == 0 || bPtr == 0 || len <= 0) return false;
  for (let i: i32 = 0; i < len; i++) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) {
      return false;
    }
  }
  return true;
}

@no_alloc
function findFileByName(srv: FsServer, namePtr: usize, nameLen: i32): i32 {
  for (let i: i32 = 0; i < FS_MAX_FILES; i++) {
    let f: FsFileEntry = fsFileAt(srv, i);
    if (f.used != 0 && f.nameLen == nameLen) {
      if (namesEqual(fsFileNamePtr(srv, i), namePtr, nameLen)) {
        return i;
      }
    }
  }
  return -1;
}

@no_alloc
function findFreeFileSlot(srv: FsServer): i32 {
  for (let i: i32 = 0; i < FS_MAX_FILES; i++) {
    let f: FsFileEntry = fsFileAt(srv, i);
    if (f.used == 0) return i;
  }
  return -1;
}

@no_alloc
function allocFd(srv: FsServer, fileIdx: i32, flags: i32, ownerTid: i32): i32 {
  for (let i: i32 = 0; i < FS_MAX_FDS; i++) {
    let d: FsFdEntry = fsFdAt(srv, i);
    if (d.used == 0) {
      d.used = 1;
      d.fileIdx = fileIdx;
      d.flags = flags;
      d.cursor = 0;
      d.ownerTid = ownerTid;
      d._pad0 = 0;
      let f: FsFileEntry = fsFileAt(srv, fileIdx);
      f.openCount = f.openCount + 1;
      return i;
    }
  }
  return KERR_NOSPC;
}

@no_alloc
function extractNameFromMsg(srv: FsServer, rx: IpcMessage, outLenPtr: ptr<i32>): i32 {
  let reqLen: i32 = rx.w3 as i32;
  if (reqLen <= 0 || reqLen > FS_MAX_NAME_LEN) return KERR_INVAL;
  let nameTmpPtr: usize = (&srv.nameTmp0) as usize;
  memZero(nameTmpPtr, FS_MAX_NAME_LEN);

  if (rx.capCount >= 1 && rx.cap0 >= 0) {
    if (rx.w2 < (0 as i64)) return KERR_INVAL;
    let vmoPtr: usize = resolveVmoCap(
      srv.cspacePtr,
      srv.objTblPtr,
      rx.cap0,
      CAP_READ,
      &srv.errCount
    );
    if (vmoPtr == 0) return srv.errCount;
    let v: Vmo = changetype<Vmo>(vmoPtr);
    let off: usize = rx.w2 as usize;
    if (off + (reqLen as usize) > v.sizeBytes || off + (reqLen as usize) < off) {
      return KERR_INVAL;
    }
    let rRc: i32 = vmoRead(vmoPtr, off, nameTmpPtr, reqLen);
    if (rRc < 0) return rRc;
    if (rRc != reqLen) return KERR_IO;
  } else {
    // Allow short names <= 16 bytes packed inline into w4..w5 when no VMO cap is attached
    if (reqLen > 16) return KERR_BADCAP;
    store<i64>(nameTmpPtr, rx.w4);
    store<i64>(nameTmpPtr + (8 as usize), rx.w5);
  }

  let actualLen: i32 = 0;
  while (actualLen < reqLen && load<u8>(nameTmpPtr + (actualLen as usize)) != (0 as u8)) {
    actualLen += 1;
  }
  if (actualLen <= 0) return KERR_INVAL;
  outLenPtr[0] = actualLen;
  return KERR_OK;
}

@no_alloc
export fn fsServerInitAt(
  srvPtr: usize,
  cspacePtr: usize,
  objTblPtr: usize,
  regPtr: usize,
  epCap: i32,
  blkEpCap: i32,
  blkVmoCap: i32
): i32 {
  if (srvPtr == 0 || cspacePtr == 0 || objTblPtr == 0) return KERR_INVAL;

  let epSlotPtr: usize = cspaceSlotPtr(cspacePtr, epCap, CAP_RECV);
  if (epSlotPtr == 0) return capErr(cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  if (capObjGet(objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT) == 0) return KERR_NOENT;

  if (blkEpCap >= 0) {
    let bEpSlotPtr: usize = cspaceSlotPtr(cspacePtr, blkEpCap, CAP_SEND);
    if (bEpSlotPtr == 0) return capErr(cspacePtr);
    let bEpSlot: CapSlot = changetype<CapSlot>(bEpSlotPtr);
    if (bEpSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
    if (capObjGet(objTblPtr, bEpSlot.objId, CAP_OBJ_ENDPOINT) == 0) return KERR_NOENT;
  }

  if (blkVmoCap >= 0) {
    let bVmoSlotPtr: usize = cspaceSlotPtr(cspacePtr, blkVmoCap, CAP_READ | CAP_WRITE);
    if (bVmoSlotPtr == 0) return capErr(cspacePtr);
    let bVmoSlot: CapSlot = changetype<CapSlot>(bVmoSlotPtr);
    if (bVmoSlot.objKind != CAP_OBJ_VMO) return KERR_BADCAP;
    if (capObjGet(objTblPtr, bVmoSlot.objId, CAP_OBJ_VMO) == 0) return KERR_NOENT;
  }

  let totalBytes: i32 = fsServerRequiredBytes();
  memZero(srvPtr, totalBytes);

  let filesPtr: usize = srvPtr + (sizeof(FsServer) as usize);
  let namesPtr: usize = filesPtr + ((FS_MAX_FILES * sizeof(FsFileEntry)) as usize);
  let fdsPtr: usize = namesPtr + ((FS_MAX_FILES * FS_MAX_NAME_LEN) as usize);
  let dataPtr: usize = fdsPtr + ((FS_MAX_FDS * sizeof(FsFdEntry)) as usize);

  let srv: FsServer = changetype<FsServer>(srvPtr);
  srv.cspacePtr = cspacePtr;
  srv.objTblPtr = objTblPtr;
  srv.regPtr = regPtr;
  srv.epHandle = epCap;
  srv.blkEpHandle = blkEpCap >= 0 ? blkEpCap : CAP_HANDLE_INVALID;
  srv.blkVmoHandle = blkVmoCap >= 0 ? blkVmoCap : CAP_HANDLE_INVALID;
  srv.blkStartSector = 0 as i64;
  srv.filesPtr = filesPtr;
  srv.namesPtr = namesPtr;
  srv.fdsPtr = fdsPtr;
  srv.dataPtr = dataPtr;
  srv.fileCount = 0;
  srv.nextInodeId = 1;
  srv.reqCount = 0;
  srv.errCount = 0;
  srv.pendingClientTid = -1;
  srv.pendingIsLoad = 0;
  srv.pendingBytes = 0;

  for (let i: i32 = 0; i < FS_MAX_FILES; i++) {
    let f: FsFileEntry = fsFileAt(srv, i);
    f.dataOffset = i * FS_FILE_BLOCK_BYTES;
  }

  if (regPtr != 0) {
    let regRc: i32 = registryRegister(
      regPtr,
      "fs" as usize,
      2,
      epSlot.objId,
      epCap
    );
    if (regRc < 0) return regRc;
  }

  return KERR_OK;
}

@no_alloc
export fn fsServerAttachBlk(
  srvPtr: usize,
  blkEpCap: i32,
  blkVmoCap: i32,
  startSector: i64
): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: FsServer = changetype<FsServer>(srvPtr);
  if (srv.cspacePtr == 0 || srv.objTblPtr == 0) return KERR_INVAL;

  if (blkEpCap >= 0) {
    let epPtr: usize = resolveEpCap(srv.cspacePtr, srv.objTblPtr, blkEpCap, CAP_SEND, &srv.errCount);
    if (epPtr == 0) return srv.errCount;
    srv.blkEpHandle = blkEpCap;
  }
  if (blkVmoCap >= 0) {
    let vPtr: usize = resolveVmoCap(
      srv.cspacePtr,
      srv.objTblPtr,
      blkVmoCap,
      CAP_READ | CAP_WRITE,
      &srv.errCount
    );
    if (vPtr == 0) return srv.errCount;
    srv.blkVmoHandle = blkVmoCap;
  }
  if (startSector >= (0 as i64)) {
    srv.blkStartSector = startSector;
  }
  return KERR_OK;
}

@no_alloc
function alignUp512(v: i32): i32 {
  return (v + 511) & (-512);
}

@no_alloc
function serializeFsToBlkVmo(srv: FsServer, blkVmoPtr: usize): i32 {
  let v: Vmo = changetype<Vmo>(blkVmoPtr);
  if ((v.sizeBytes as i32) < FS_BLK_HDR_BYTES) return KERR_NOSPC;

  // Build header record-by-record into blkVmoPtr directly via vmoWrite
  let curPayloadOff: i32 = FS_BLK_HDR_BYTES;
  let entryIdx: i32 = 0;

  for (let i: i32 = 0; i < FS_MAX_FILES; i++) {
    let f: FsFileEntry = fsFileAt(srv, i);
    if (f.used == 0) continue;

    let alignedData: i32 = alignUp512(f.size > 0 ? f.size : 1);
    if (curPayloadOff + alignedData > (v.sizeBytes as i32)) {
      return KERR_NOSPC;
    }

    // Write file payload into blkVmoPtr at curPayloadOff
    if (f.size > 0) {
      let wDataRc: i32 = vmoWrite(blkVmoPtr, curPayloadOff as usize, fsFileDataPtr(srv, f), f.size);
      if (wDataRc < 0) return wDataRc;
    }

    // Pack 80-byte record into srv.nameTmp0 (64 bytes is too small for 80, use blkReq/tx or write 16 + 64)
    // Write 16-byte header metadata using blkReq8..blkReq9 (or write two vmoWrite calls)
    let metaPtr: usize = (&srv.nameTmp0) as usize;
    memZero(metaPtr, FS_MAX_NAME_LEN);
    store<i32>(metaPtr + (0 as usize), f.size);
    store<i32>(metaPtr + (4 as usize), f.nameLen);
    store<i32>(metaPtr + (8 as usize), f.mode);
    store<i32>(metaPtr + (12 as usize), curPayloadOff);

    let recBase: usize = (16 + entryIdx * FS_BLK_REC_BYTES) as usize;
    let r1: i32 = vmoWrite(blkVmoPtr, recBase, metaPtr, 16);
    if (r1 < 0) return r1;
    let r2: i32 = vmoWrite(blkVmoPtr, recBase + (16 as usize), fsFileNamePtr(srv, i), f.nameLen);
    if (r2 < 0) return r2;

    f.dirty = 0;
    curPayloadOff += alignedData;
    entryIdx += 1;
  }

  let topHdrPtr: usize = (&srv.nameTmp0) as usize;
  memZero(topHdrPtr, 16);
  store<i32>(topHdrPtr + (0 as usize), FS_BLK_MAGIC);
  store<i32>(topHdrPtr + (4 as usize), FS_BLK_VERSION);
  store<i32>(topHdrPtr + (8 as usize), entryIdx);
  store<i32>(topHdrPtr + (12 as usize), curPayloadOff);
  let hRc: i32 = vmoWrite(blkVmoPtr, 0 as usize, topHdrPtr, 16);
  if (hRc < 0) return hRc;

  return curPayloadOff;
}

@no_alloc
function deserializeFsFromBlkVmo(srv: FsServer, blkVmoPtr: usize): i32 {
  let v: Vmo = changetype<Vmo>(blkVmoPtr);
  if ((v.sizeBytes as i32) < FS_BLK_HDR_BYTES) return KERR_INVAL;

  let topHdrPtr: usize = (&srv.nameTmp0) as usize;
  let rRc: i32 = vmoRead(blkVmoPtr, 0 as usize, topHdrPtr, 16);
  if (rRc < 0) return rRc;

  let magic: i32 = load<i32>(topHdrPtr + (0 as usize));
  let ver: i32 = load<i32>(topHdrPtr + (4 as usize));
  let entryCount: i32 = load<i32>(topHdrPtr + (8 as usize));
  if (magic != FS_BLK_MAGIC || ver != FS_BLK_VERSION) return KERR_IO;
  if (entryCount < 0 || entryCount > FS_MAX_FILES) return KERR_IO;

  // Reset in-memory file table and FDs before restoring
  for (let i: i32 = 0; i < FS_MAX_FILES; i++) {
    let f: FsFileEntry = fsFileAt(srv, i);
    f.used = 0;
    f.openCount = 0;
    f.size = 0;
    f.nameLen = 0;
    f.mode = 0;
    f.dirty = 0;
    f.inodeId = 0;
    f.dataOffset = i * FS_FILE_BLOCK_BYTES;
    memZero(fsFileNamePtr(srv, i), FS_MAX_NAME_LEN);
  }
  for (let i: i32 = 0; i < FS_MAX_FDS; i++) {
    let d: FsFdEntry = fsFdAt(srv, i);
    d.used = 0;
    d.fileIdx = -1;
    d.flags = 0;
    d.cursor = 0;
    d.ownerTid = -1;
  }
  srv.fileCount = 0;

  for (let k: i32 = 0; k < entryCount; k++) {
    let recBase: usize = (16 + k * FS_BLK_REC_BYTES) as usize;
    let metaPtr: usize = (&srv.nameTmp0) as usize;
    let mRc: i32 = vmoRead(blkVmoPtr, recBase, metaPtr, 16);
    if (mRc < 0) return mRc;

    let fSize: i32 = load<i32>(metaPtr + (0 as usize));
    let fNameLen: i32 = load<i32>(metaPtr + (4 as usize));
    let fMode: i32 = load<i32>(metaPtr + (8 as usize));
    let payloadOff: i32 = load<i32>(metaPtr + (12 as usize));

    if (fNameLen <= 0 || fNameLen > FS_MAX_NAME_LEN || fSize < 0 || fSize > FS_FILE_BLOCK_BYTES) {
      return KERR_IO;
    }
    if (payloadOff < FS_BLK_HDR_BYTES || payloadOff + fSize > (v.sizeBytes as i32)) {
      return KERR_IO;
    }

    let f: FsFileEntry = fsFileAt(srv, k);
    let nRc: i32 = vmoRead(blkVmoPtr, recBase + (16 as usize), fsFileNamePtr(srv, k), fNameLen);
    if (nRc < 0) return nRc;

    if (fSize > 0) {
      let dRc: i32 = vmoRead(blkVmoPtr, payloadOff as usize, fsFileDataPtr(srv, f), fSize);
      if (dRc < 0) return dRc;
    }

    f.used = 1;
    f.openCount = 0;
    f.size = fSize;
    f.nameLen = fNameLen;
    f.mode = fMode;
    f.dirty = 0;
    f.inodeId = srv.nextInodeId;
    srv.nextInodeId = srv.nextInodeId + 1;
    srv.fileCount = srv.fileCount + 1;
  }

  return KERR_OK;
}

@no_alloc
export fn fsServerPollPendingBlk(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32
): i32 {
  if (srvPtr == 0 || schedPtr == 0) return KERR_INVAL;
  let srv: FsServer = changetype<FsServer>(srvPtr);
  if (srv.pendingClientTid < 0) return KERR_NOENT;

  let selfPtr: usize = microSchedThreadPtr(schedPtr, serverTid);
  if (selfPtr == 0) return KERR_INVAL;
  let selfTh: MicroThread = changetype<MicroThread>(selfPtr);
  // Still waiting for blk_server to receive/reply
  if (
    selfTh.state == TH_BLOCK_SEND ||
    selfTh.state == TH_BLOCK_RECV ||
    selfTh.ipcReplyWait != 0
  ) {
    return 1;
  }

  let blkRepPtr: usize = (&srv.blkRep0) as usize;
  let blkRep: IpcMessage = changetype<IpcMessage>(blkRepPtr);
  let blkStatus: i32 = blkRep.w0 as i32;

  if (blkStatus == KERR_OK && srv.pendingIsLoad != 0) {
    let blkVmoPtr: usize = resolveVmoCap(
      srv.cspacePtr,
      srv.objTblPtr,
      srv.blkVmoHandle,
      CAP_READ | CAP_WRITE,
      &srv.errCount
    );
    if (blkVmoPtr == 0) {
      blkStatus = srv.errCount;
    } else {
      blkStatus = deserializeFsFromBlkVmo(srv, blkVmoPtr);
    }
  }

  let txPtr: usize = (&srv.txMsg0) as usize;
  memZero(txPtr, sizeof(IpcMessage));
  let tx: IpcMessage = changetype<IpcMessage>(txPtr);
  tx.w0 = blkStatus as i64;
  tx.w1 = blkStatus == KERR_OK ? (srv.pendingBytes as i64) : (0 as i64);

  let clientTid: i32 = srv.pendingClientTid;
  srv.pendingClientTid = -1;
  srv.pendingIsLoad = 0;
  srv.pendingBytes = 0;

  let clientPtr: usize = microSchedThreadPtr(schedPtr, clientTid);
  if (clientPtr != 0 && changetype<MicroThread>(clientPtr).ipcReplyWait != 0) {
    let repRc: i32 = ipcReply(schedPtr, clientTid, txPtr);
    if (repRc < 0) return repRc;
  }

  return blkStatus;
}

@no_alloc
function startBlkSync(
  srv: FsServer,
  schedPtr: usize,
  serverTid: i32,
  clientTid: i32,
  isLoad: bool,
  startSector: i64,
  reqLoadBytes: i32
): i32 {
  if (srv.blkEpHandle < 0 || srv.blkVmoHandle < 0) return KERR_NOENT;
  let blkEpPtr: usize = resolveEpCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.blkEpHandle,
    CAP_SEND,
    &srv.errCount
  );
  if (blkEpPtr == 0) return srv.errCount;

  let blkVmoPtr: usize = resolveVmoCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.blkVmoHandle,
    CAP_READ | CAP_WRITE,
    &srv.errCount
  );
  if (blkVmoPtr == 0) return srv.errCount;

  let v: Vmo = changetype<Vmo>(blkVmoPtr);
  let transferBytes: i32 = 0;
  if (!isLoad) {
    transferBytes = serializeFsToBlkVmo(srv, blkVmoPtr);
    if (transferBytes < 0) return transferBytes;
  } else {
    let maxBytes: i32 = reqLoadBytes > 0 ? reqLoadBytes : (v.sizeBytes as i32);
    if (maxBytes > (v.sizeBytes as i32)) maxBytes = v.sizeBytes as i32;
    transferBytes = (maxBytes / FS_BLK_SECTOR_BYTES) * FS_BLK_SECTOR_BYTES;
    if (transferBytes < FS_BLK_HDR_BYTES) return KERR_INVAL;
  }

  let blkReqPtr: usize = (&srv.blkReq0) as usize;
  let blkRepPtr: usize = (&srv.blkRep0) as usize;
  memZero(blkReqPtr, sizeof(IpcMessage));
  memZero(blkRepPtr, sizeof(IpcMessage));

  let blkReq: IpcMessage = changetype<IpcMessage>(blkReqPtr);
  blkReq.w0 = isLoad ? BLK_IPC_READ : BLK_IPC_WRITE;
  blkReq.w1 = startSector >= (0 as i64) ? startSector : srv.blkStartSector;
  blkReq.w2 = 0 as i64;
  blkReq.w3 = transferBytes as i64;
  blkReq.capCount = 1;
  blkReq.cap0 = srv.blkVmoHandle;
  blkReq.rights0 = CAP_READ | CAP_WRITE;

  let callRc: i32 = ipcCall(
    schedPtr,
    blkEpPtr,
    serverTid,
    blkReqPtr,
    blkRepPtr,
    0 as i64
  );
  if (callRc < 0) return callRc;

  srv.pendingClientTid = clientTid;
  srv.pendingIsLoad = isLoad ? 1 : 0;
  srv.pendingBytes = transferBytes;
  return 1;
}

@no_alloc
export fn fsServerHandleIpcOnce(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32
): i32 {
  if (srvPtr == 0 || schedPtr == 0) return KERR_INVAL;
  let srv: FsServer = changetype<FsServer>(srvPtr);
  if (srv.cspacePtr == 0 || srv.objTblPtr == 0) return KERR_INVAL;

  if (srv.pendingClientTid >= 0) {
    return fsServerPollPendingBlk(srvPtr, schedPtr, serverTid);
  }

  let epPtr: usize = resolveEpCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.epHandle,
    CAP_RECV,
    &srv.errCount
  );
  if (epPtr == 0) return srv.errCount;

  let rxPtr: usize = (&srv.rxMsg0) as usize;
  let txPtr: usize = (&srv.txMsg0) as usize;
  memZero(rxPtr, sizeof(IpcMessage));
  memZero(txPtr, sizeof(IpcMessage));

  let recvRc: i32 = ipcRecv(schedPtr, epPtr, serverTid, rxPtr);
  if (recvRc != KERR_OK) return recvRc;

  let rx: IpcMessage = changetype<IpcMessage>(rxPtr);
  let tx: IpcMessage = changetype<IpcMessage>(txPtr);
  let op: i64 = rx.w0;
  let status: i32 = KERR_OK;
  let deferReply: bool = false;

  srv.reqCount = srv.reqCount + 1;

  if (op == FS_OP_OPEN) {
    let flags: i64 = rx.w1;
    let actualNameLen: i32 = 0;
    status = extractNameFromMsg(srv, rx, &srv.errCount);
    if (status == KERR_OK) {
      actualNameLen = srv.errCount;
      let nameTmpPtr: usize = (&srv.nameTmp0) as usize;
      let idx: i32 = findFileByName(srv, nameTmpPtr, actualNameLen);
      if (idx < 0) {
        if ((flags & FS_O_CREAT) == (0 as i64)) {
          status = KERR_NOENT;
        } else {
          idx = findFreeFileSlot(srv);
          if (idx < 0) {
            status = KERR_NOSPC;
          } else {
            let nf: FsFileEntry = fsFileAt(srv, idx);
            nf.used = 1;
            nf.openCount = 0;
            nf.size = 0;
            nf.nameLen = actualNameLen;
            nf.mode = (flags as i32);
            nf.dirty = 1;
            nf.inodeId = srv.nextInodeId;
            srv.nextInodeId = srv.nextInodeId + 1;
            memZero(fsFileNamePtr(srv, idx), FS_MAX_NAME_LEN);
            memCopy(fsFileNamePtr(srv, idx), nameTmpPtr, actualNameLen);
            memZero(fsFileDataPtr(srv, nf), FS_FILE_BLOCK_BYTES);
            srv.fileCount = srv.fileCount + 1;
          }
        }
      } else if ((flags & FS_O_TRUNC) != (0 as i64)) {
        let ef: FsFileEntry = fsFileAt(srv, idx);
        ef.size = 0;
        ef.dirty = 1;
      }

      if (status == KERR_OK && idx >= 0) {
        let effFlags: i32 = (flags & (FS_O_RDONLY | FS_O_WRONLY)) != (0 as i64)
          ? (flags as i32)
          : (FS_O_RDWR as i32);
        let fd: i32 = allocFd(srv, idx, effFlags, rx.senderTid);
        if (fd < 0) {
          status = fd;
        } else {
          let fOpen: FsFileEntry = fsFileAt(srv, idx);
          tx.w1 = fd as i64;
          tx.w2 = fOpen.size as i64;
          tx.w3 = fOpen.inodeId as i64;
        }
      }
    }
  } else if (op == FS_OP_READ || op == FS_OP_WRITE) {
    let isWrite: bool = op == FS_OP_WRITE;
    let fd: i32 = rx.w1 as i32;
    let vmoOff: usize = rx.w2 as usize;
    let reqLen: i32 = rx.w3 as i32;
    let reqFileOff: i64 = rx.w4;
    let clientCap: i32 = rx.cap0;

    if (fd < 0 || fd >= FS_MAX_FDS || rx.w2 < (0 as i64) || reqLen < 0) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || clientCap < 0) {
      status = KERR_BADCAP;
    } else {
      // Capability enforcement:
      // FS_OP_READ writes file data into client's VMO -> requires CAP_WRITE.
      // FS_OP_WRITE reads file data from client's VMO -> requires CAP_READ.
      let reqRights: i32 = isWrite ? CAP_READ : CAP_WRITE;
      let clientVmoPtr: usize = resolveVmoCap(
        srv.cspacePtr,
        srv.objTblPtr,
        clientCap,
        reqRights,
        &srv.errCount
      );
      if (clientVmoPtr == 0) {
        status = srv.errCount;
      } else {
        let d: FsFdEntry = fsFdAt(srv, fd);
        if (d.used == 0 || d.fileIdx < 0 || d.fileIdx >= FS_MAX_FILES) {
          status = KERR_BADCAP;
        } else {
          let f: FsFileEntry = fsFileAt(srv, d.fileIdx);
          let cv: Vmo = changetype<Vmo>(clientVmoPtr);
          let fOff: i32 = reqFileOff >= (0 as i64) ? (reqFileOff as i32) : d.cursor;
          if (fOff < 0 || vmoOff + (reqLen as usize) > cv.sizeBytes || vmoOff + (reqLen as usize) < vmoOff) {
            status = KERR_INVAL;
          } else if (isWrite) {
            if (d.flags != 0 && (d.flags & (FS_O_WRONLY as i32)) == 0) {
              status = KERR_PERM;
            } else if (fOff + reqLen > FS_FILE_BLOCK_BYTES) {
              status = KERR_NOSPC;
            } else {
              let wRc: i32 = vmoRead(clientVmoPtr, vmoOff, fsFileDataPtr(srv, f) + (fOff as usize), reqLen);
              if (wRc < 0) {
                status = wRc;
              } else {
                if (fOff + wRc > f.size) f.size = fOff + wRc;
                f.dirty = 1;
                if (reqFileOff < (0 as i64)) d.cursor = fOff + wRc;
                tx.w1 = wRc as i64;
                tx.w2 = f.size as i64;
              }
            }
          } else {
            if (d.flags != 0 && (d.flags & (FS_O_RDONLY as i32)) == 0) {
              status = KERR_PERM;
            } else {
              let avail: i32 = f.size - fOff;
              if (avail < 0) avail = 0;
              let toRead: i32 = reqLen < avail ? reqLen : avail;
              let rRc: i32 = toRead > 0
                ? vmoWrite(clientVmoPtr, vmoOff, fsFileDataPtr(srv, f) + (fOff as usize), toRead)
                : 0;
              if (rRc < 0) {
                status = rRc;
              } else {
                if (reqFileOff < (0 as i64)) d.cursor = fOff + rRc;
                tx.w1 = rRc as i64;
                tx.w2 = f.size as i64;
              }
            }
          }
        }
      }
    }
  } else if (op == FS_OP_CLOSE) {
    let fd: i32 = rx.w1 as i32;
    if (fd < 0 || fd >= FS_MAX_FDS) {
      status = KERR_INVAL;
    } else {
      let d: FsFdEntry = fsFdAt(srv, fd);
      if (d.used == 0) {
        status = KERR_NOENT;
      } else {
        if (d.fileIdx >= 0 && d.fileIdx < FS_MAX_FILES) {
          let f: FsFileEntry = fsFileAt(srv, d.fileIdx);
          if (f.openCount > 0) f.openCount = f.openCount - 1;
        }
        d.used = 0;
        d.fileIdx = -1;
        d.cursor = 0;
        d.flags = 0;
        d.ownerTid = -1;
      }
    }
  } else if (op == FS_OP_STAT) {
    let fdOrNeg: i32 = rx.w1 as i32;
    let targetIdx: i32 = -1;
    if (fdOrNeg >= 0) {
      if (fdOrNeg >= FS_MAX_FDS) {
        status = KERR_INVAL;
      } else {
        let d: FsFdEntry = fsFdAt(srv, fdOrNeg);
        if (d.used == 0 || d.fileIdx < 0 || d.fileIdx >= FS_MAX_FILES) {
          status = KERR_NOENT;
        } else {
          targetIdx = d.fileIdx;
        }
      }
    } else {
      status = extractNameFromMsg(srv, rx, &srv.errCount);
      if (status == KERR_OK) {
        let actualNameLen: i32 = srv.errCount;
        targetIdx = findFileByName(srv, (&srv.nameTmp0) as usize, actualNameLen);
        if (targetIdx < 0) status = KERR_NOENT;
      }
    }

    if (status == KERR_OK && targetIdx >= 0) {
      let f: FsFileEntry = fsFileAt(srv, targetIdx);
      tx.w1 = f.size as i64;
      tx.w2 = f.inodeId as i64;
      tx.w3 = f.openCount as i64;
      tx.w4 = f.dirty as i64;
    }
  } else if (op == FS_OP_FLUSH_BLK || op == FS_OP_LOAD_BLK) {
    let isLoad: bool = (op == FS_OP_LOAD_BLK) || (rx.w1 != (0 as i64));
    let startSec: i64 = rx.w2;
    let maxBytes: i32 = rx.w3 as i32;
    let syncRc: i32 = startBlkSync(
      srv,
      schedPtr,
      serverTid,
      rx.senderTid,
      isLoad,
      startSec,
      maxBytes
    );
    if (syncRc == 1) {
      deferReply = true;
    } else {
      status = syncRc;
    }
  } else {
    status = KERR_NOTSUP;
  }

  cleanupReceivedCaps(srv.cspacePtr, rxPtr);

  if (deferReply) {
    return 1;
  }

  if (status != KERR_OK) {
    srv.errCount = status;
  }
  tx.w0 = status as i64;

  let senderTid: i32 = rx.senderTid;
  if (senderTid >= 0) {
    let senderPtr: usize = microSchedThreadPtr(schedPtr, senderTid);
    if (senderPtr != 0 && changetype<MicroThread>(senderPtr).ipcReplyWait != 0) {
      let repRc: i32 = ipcReply(schedPtr, senderTid, txPtr);
      if (repRc < 0) return repRc;
    }
  }

  return status;
}
