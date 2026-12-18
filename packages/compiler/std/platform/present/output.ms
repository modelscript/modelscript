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

export function presentOutputMgrRequiredBytes(maxOutputs: i32): i32 {
  if (maxOutputs <= 0) return 0;
  return maxOutputs * (sizeof(PresentOutput) as i32);
}

export function presentOutputPtr(mgrPtr: usize, outId: i32): usize {
  if (mgrPtr == 0 || outId < 0) return 0;
  let m: PresentOutputManager = (mgrPtr as PresentOutputManager);
  if (m.outputsPtr == 0 || outId >= m.outputCount) return 0;
  return m.outputsPtr + ((outId * (sizeof(PresentOutput) as i32)) as usize);
}

export function presentOutputMgrInitAt(
  mgrPtr: usize,
  memPtr: usize,
  maxOutputs: i32
): usize {
  if (mgrPtr == 0 || memPtr == 0 || maxOutputs <= 0) return 0;
  memZero(memPtr, presentOutputMgrRequiredBytes(maxOutputs));
  let m: PresentOutputManager = (mgrPtr as PresentOutputManager);
  m.maxOutputs = maxOutputs;
  m.outputCount = 0;
  m.outputsPtr = memPtr;
  return mgrPtr;
}

export function presentOutputAdd(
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
  let m: PresentOutputManager = (mgrPtr as PresentOutputManager);
  if (m.outputsPtr == 0 || m.outputCount >= m.maxOutputs) return KERR_NOSPC;

  let id: i32 = m.outputCount;
  m.outputCount = id + 1;
  let op: usize = presentOutputPtr(mgrPtr, id);
  let o: PresentOutput = (op as PresentOutput);
  o.used = 1;
  o.x = x;
  o.y = y;
  o.width = w;
  o.height = h;
  o.refreshMhz = refreshMhz if refreshMhz > 0 else 60000;
  o.scaleNum = scaleNum if scaleNum > 0 else 1;
  o.scaleDen = scaleDen if scaleDen > 0 else 1;
  o.cursorX = 0;
  o.cursorY = 0;
  o.cursorVisible = 0;
  o.cursorSurfaceId = -1;
  o.scanoutFn = scanoutFn;
  o.scanoutCtxPtr = scanoutCtxPtr;
  o.framesPresented = 0i64;
  return id;
}

export function presentOutputLogicalToPhysical(outPtr: usize, logicalVal: i32): i32 {
  if (outPtr == 0) return logicalVal;
  let o: PresentOutput = (outPtr as PresentOutput);
  let den: i32 = o.scaleDen if o.scaleDen > 0 else 1;
  let num: i32 = o.scaleNum if o.scaleNum > 0 else 1;
  return (logicalVal * num + (den >> 1)) / den;
}

export function presentOutputSetCursor(
  outPtr: usize,
  surfaceId: i32,
  x: i32,
  y: i32,
  visible: i32
): i32 {
  if (outPtr == 0) return KERR_INVAL;
  let o: PresentOutput = (outPtr as PresentOutput);
  o.cursorSurfaceId = surfaceId;
  o.cursorX = x;
  o.cursorY = y;
  o.cursorVisible = 1 if visible != 0 else 0;
  return KERR_OK;
}

export function presentOutputFindAt(mgrPtr: usize, x: i32, y: i32): i32 {
  if (mgrPtr == 0) return -1;
  let m: PresentOutputManager = (mgrPtr as PresentOutputManager);
  for (let i: i32 = 0; i < m.outputCount; i++) {
    let o: PresentOutput = ((presentOutputPtr(mgrPtr, i)) as PresentOutput);
    if (o.used != 0 && x >= o.x && y >= o.y && x < o.x + o.width && y < o.y + o.height) {
      return i;
    }
  }
  return -1;
}
