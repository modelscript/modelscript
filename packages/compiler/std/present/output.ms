// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-Output Display Topology, Fractional HiDPI Scaling, & Hardware Cursor Planes.
// Zero-allocation: operates strictly on caller-provided output tables.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../sys/core/types";

export struct PresentOutput {
  used: i32;
  x: i32;
  y: i32;
  width: i32;
  height: i32;
  refreshMhz: i32;
  scaleNum: i32;
  scaleDen: i32;
  cursorX: i32;
  cursorY: i32;
  cursorVisible: i32;
  cursorSurfaceId: i32;
  scanoutFn: usize;
  scanoutCtxPtr: usize;
  framesPresented: i64;
}

export struct PresentOutputManager {
  maxOutputs: i32;
  outputCount: i32;
  outputsPtr: usize;
}

export fn presentOutputMgrRequiredBytes(maxOutputs: i32): i32 {
  if (maxOutputs <= 0) return 0;
  return maxOutputs * (sizeof(PresentOutput) as i32);
}

export fn presentOutputPtr(mgrPtr: usize, outId: i32): usize {
  if (mgrPtr == 0 || outId < 0) return 0;
  let m: PresentOutputManager = changetype<PresentOutputManager>(mgrPtr);
  if (m.outputsPtr == 0 || outId >= m.outputCount) return 0;
  return m.outputsPtr + ((outId * (sizeof(PresentOutput) as i32)) as usize);
}

export fn presentOutputMgrInitAt(
  mgrPtr: usize,
  memPtr: usize,
  maxOutputs: i32
): usize {
  if (mgrPtr == 0 || memPtr == 0 || maxOutputs <= 0) return 0;
  memZero(memPtr, presentOutputMgrRequiredBytes(maxOutputs));
  let m: PresentOutputManager = changetype<PresentOutputManager>(mgrPtr);
  m.maxOutputs = maxOutputs;
  m.outputCount = 0;
  m.outputsPtr = memPtr;
  return mgrPtr;
}

export fn presentOutputAdd(
  mgrPtr: usize,
  x: i32,
  y: i32,
  w: i32,
  h: i32,
  refreshMhz: i32,
  scaleNum: i32,
  scaleDen: i32,
  scanoutFn: usize,
  scanoutCtxPtr: usize
): i32 {
  if (mgrPtr == 0 || w <= 0 || h <= 0) return KERR_INVAL;
  let m: PresentOutputManager = changetype<PresentOutputManager>(mgrPtr);
  if (m.outputsPtr == 0 || m.outputCount >= m.maxOutputs) return KERR_NOSPC;

  let id: i32 = m.outputCount;
  m.outputCount = id + 1;
  let op: usize = presentOutputPtr(mgrPtr, id);
  let o: PresentOutput = changetype<PresentOutput>(op);
  o.used = 1;
  o.x = x;
  o.y = y;
  o.width = w;
  o.height = h;
  o.refreshMhz = refreshMhz > 0 ? refreshMhz : 60000;
  o.scaleNum = scaleNum > 0 ? scaleNum : 1;
  o.scaleDen = scaleDen > 0 ? scaleDen : 1;
  o.cursorX = 0;
  o.cursorY = 0;
  o.cursorVisible = 0;
  o.cursorSurfaceId = -1;
  o.scanoutFn = scanoutFn;
  o.scanoutCtxPtr = scanoutCtxPtr;
  o.framesPresented = 0 as i64;
  return id;
}

export fn presentOutputLogicalToPhysical(outPtr: usize, logicalVal: i32): i32 {
  if (outPtr == 0) return logicalVal;
  let o: PresentOutput = changetype<PresentOutput>(outPtr);
  let den: i32 = o.scaleDen > 0 ? o.scaleDen : 1;
  let num: i32 = o.scaleNum > 0 ? o.scaleNum : 1;
  return (logicalVal * num + (den >> 1)) / den;
}

export fn presentOutputSetCursor(
  outPtr: usize,
  surfaceId: i32,
  x: i32,
  y: i32,
  visible: i32
): i32 {
  if (outPtr == 0) return KERR_INVAL;
  let o: PresentOutput = changetype<PresentOutput>(outPtr);
  o.cursorSurfaceId = surfaceId;
  o.cursorX = x;
  o.cursorY = y;
  o.cursorVisible = visible != 0 ? 1 : 0;
  return KERR_OK;
}

export fn presentOutputFindAt(mgrPtr: usize, x: i32, y: i32): i32 {
  if (mgrPtr == 0) return -1;
  let m: PresentOutputManager = changetype<PresentOutputManager>(mgrPtr);
  for (let i: i32 = 0; i < m.outputCount; i++) {
    let o: PresentOutput = changetype<PresentOutput>(presentOutputPtr(mgrPtr, i));
    if (o.used != 0 && x >= o.x && y >= o.y && x < o.x + o.width && y < o.y + o.height) {
      return i;
    }
  }
  return -1;
}
