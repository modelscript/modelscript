// SPDX-License-Identifier: AGPL-3.0-or-later
// Capability-Gated Zero-Copy Clipboard & Drag-and-Drop (wl_data_device semantics).
// Only the focused client can publish or paste; target receives an attenuated CAP_READ | CAP_MAP VMO.

import { KERR_BADCAP, KERR_INVAL, KERR_OK, KERR_PERM, memZero } from "../sys/core/types";
import { CAP_MAP, CAP_READ } from "../sys/cap/rights";
import { CAP_OBJ_VMO } from "../sys/cap/objects";
import { CapSlot, cspaceDerive, cspaceSlotPtr } from "../sys/cap/cspace";

export const MIME_TEXT_PLAIN: i32 = 1;
export const MIME_TEXT_UTF8: i32 = 2;
export const MIME_IMAGE_QOI: i32 = 4;
export const MIME_IMAGE_RGBA8: i32 = 8;
export const MIME_APP_OCTET: i32 = 16;

export struct DataDeviceManager {
  srvCSpacePtr: usize;
  clipValid: i32;
  clipMimeMask: i32;
  clipByteLen: i32;
  clipVmoHandle: i32;
  clipSerial: i32;
  _pad0: i32;
  clipSourceToken: i64;
  dndActive: i32;
  dndMimeMask: i32;
  dndByteLen: i32;
  dndVmoHandle: i32;
  dndGrabSerial: i32;
  dndIconNodeId: i32;
  dndSourceToken: i64;
  pasteCount: i64;
}

export function dataDeviceInit(mgrPtr: usize, srvCSpacePtr: usize): i32 {
  if (mgrPtr == 0 || srvCSpacePtr == 0) return KERR_INVAL;
  memZero(mgrPtr, sizeof(DataDeviceManager));
  let m: DataDeviceManager = (mgrPtr as DataDeviceManager);
  m.srvCSpacePtr = srvCSpacePtr;
  m.clipVmoHandle = -1;
  m.dndVmoHandle = -1;
  m.dndIconNodeId = -1;
  return KERR_OK;
}

function verifyServerVmoCap(srvCSpacePtr: usize, vmoHandle: i32): i32 {
  let sp: usize = cspaceSlotPtr(srvCSpacePtr, vmoHandle, CAP_READ);
  if (sp == 0) return KERR_BADCAP;
  let s: CapSlot = (sp as CapSlot);
  if (s.objKind != CAP_OBJ_VMO) return KERR_BADCAP;
  return KERR_OK;
}

export function dataDeviceSetSelection(
  mgrPtr: usize,
  sourceToken: i64,
  focusedToken: i64,
  vmoHandle: i32,
  mimeMask: i32,
  byteLen: i32,
  serial: i32
): i32 {
  if (mgrPtr == 0 || mimeMask == 0 || byteLen <= 0) return KERR_INVAL;
  if (sourceToken != focusedToken) return KERR_PERM;
  let m: DataDeviceManager = (mgrPtr as DataDeviceManager);
  let vRc: i32 = verifyServerVmoCap(m.srvCSpacePtr, vmoHandle);
  if (vRc != KERR_OK) return vRc;

  m.clipValid = 1;
  m.clipMimeMask = mimeMask;
  m.clipByteLen = byteLen;
  m.clipVmoHandle = vmoHandle;
  m.clipSerial = serial;
  m.clipSourceToken = sourceToken;
  return KERR_OK;
}

export function dataDevicePaste(
  mgrPtr: usize,
  targetToken: i64,
  focusedToken: i64,
  targetCSpacePtr: usize,
  reqMimeBit: i32,
  outByteLen: ptr<i32>
): i32 {
  if (mgrPtr == 0 || targetCSpacePtr == 0) return KERR_INVAL;
  if (targetToken != focusedToken) return KERR_PERM;
  let m: DataDeviceManager = (mgrPtr as DataDeviceManager);
  if (m.clipValid == 0 || m.clipVmoHandle < 0) return KERR_INVAL;
  if ((m.clipMimeMask & reqMimeBit) == 0) return KERR_INVAL;

  let derived: i32 = cspaceDerive(
    m.srvCSpacePtr, m.clipVmoHandle, targetCSpacePtr, CAP_READ | CAP_MAP, targetToken
  );
  if (derived < 0) return derived;
  if ((outByteLen as usize) != 0) outByteLen[0] = m.clipByteLen;
  m.pasteCount = m.pasteCount + (1i64);
  return derived;
}

export function dataDeviceStartDrag(
  mgrPtr: usize,
  sourceToken: i64,
  inputSerial: i32,
  validSerial: i32,
  vmoHandle: i32,
  mimeMask: i32,
  byteLen: i32,
  iconNodeId: i32
): i32 {
  if (mgrPtr == 0 || mimeMask == 0 || byteLen <= 0) return KERR_INVAL;
  if (inputSerial <= 0 || inputSerial != validSerial) return KERR_PERM;
  let m: DataDeviceManager = (mgrPtr as DataDeviceManager);
  let vRc: i32 = verifyServerVmoCap(m.srvCSpacePtr, vmoHandle);
  if (vRc != KERR_OK) return vRc;

  m.dndActive = 1;
  m.dndMimeMask = mimeMask;
  m.dndByteLen = byteLen;
  m.dndVmoHandle = vmoHandle;
  m.dndGrabSerial = inputSerial;
  m.dndIconNodeId = iconNodeId;
  m.dndSourceToken = sourceToken;
  return KERR_OK;
}

export function dataDeviceDrop(
  mgrPtr: usize,
  targetToken: i64,
  targetCSpacePtr: usize,
  reqMimeBit: i32,
  outByteLen: ptr<i32>
): i32 {
  if (mgrPtr == 0 || targetCSpacePtr == 0) return KERR_INVAL;
  let m: DataDeviceManager = (mgrPtr as DataDeviceManager);
  if (m.dndActive == 0 || m.dndVmoHandle < 0) return KERR_INVAL;
  if ((m.dndMimeMask & reqMimeBit) == 0) return KERR_INVAL;

  let derived: i32 = cspaceDerive(
    m.srvCSpacePtr, m.dndVmoHandle, targetCSpacePtr, CAP_READ | CAP_MAP, targetToken
  );
  if (derived < 0) return derived;
  if ((outByteLen as usize) != 0) outByteLen[0] = m.dndByteLen;
  m.dndActive = 0;
  m.pasteCount = m.pasteCount + (1i64);
  return derived;
}
