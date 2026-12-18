// SPDX-License-Identifier: AGPL-3.0-or-later
// Capability-Gated Screencast & Surface Capture Source for MediaGraph Pipelines.
// Zero-allocation: streams compositor display or surface frames directly into MediaBufferPools.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, KERR_PERM, memCopy } from "../sys/core/types";
import { MediaNode, MediaNodeCallArgs } from "../media/graph";
import { MediaBufferSlot, mediaPoolSlotPtr } from "../media/pool";
import { PresentSurface, presentSceneSurfacePtr } from "./scene";
import { PresentCompositor } from "./compositor";

export struct PresentCaptureSource {
  compPtr: usize;
  scenePtr: usize;
  targetSurfaceId: i32;
  active: i32;
  authorizedToken: i64;
  framesCaptured: i64;
}

export function presentCaptureInit(
  capPtr: usize,
  compPtr: usize,
  scenePtr: usize,
  targetSurfaceId: i32,
  authorizedToken: i64
): i32 {
  if (capPtr == 0 || compPtr == 0 || scenePtr == 0) return KERR_INVAL;
  let cap: PresentCaptureSource = (capPtr as PresentCaptureSource);
  cap.compPtr = compPtr;
  cap.scenePtr = scenePtr;
  cap.targetSurfaceId = targetSurfaceId;
  cap.active = 1;
  cap.authorizedToken = authorizedToken;
  cap.framesCaptured = 0i64;
  return KERR_OK;
}

export function presentCaptureReadFrame(
  capPtr: usize,
  callerToken: i64,
  dstPtr: usize,
  dstCap: i32
): i32 {
  if (capPtr == 0 || dstPtr == 0 || dstCap <= 0) return KERR_INVAL;
  let cap: PresentCaptureSource = (capPtr as PresentCaptureSource);
  if (cap.active == 0) return KERR_INVAL;
  if (callerToken != cap.authorizedToken) return KERR_PERM;

  if (cap.targetSurfaceId < 0) {
    let c: PresentCompositor = (cap.compPtr as PresentCompositor);
    if (c.dstPtr == 0 || c.dstStride <= 0 || c.dstHeight <= 0) return KERR_INVAL;
    let totalBytes: i32 = c.dstStride * c.dstHeight;
    if (dstCap < totalBytes) return KERR_NOSPC;
    memCopy(dstPtr, c.dstPtr, totalBytes);
    cap.framesCaptured = cap.framesCaptured + (1i64);
    return totalBytes;
  }

  let sp: usize = presentSceneSurfacePtr(cap.scenePtr, cap.targetSurfaceId);
  if (sp == 0) return KERR_INVAL;
  let surf: PresentSurface = (sp as PresentSurface);
  if (surf.used == 0 || surf.latchedSlot < 0 || surf.poolPtr == 0) return KERR_INVAL;
  let slotPtr: usize = mediaPoolSlotPtr(surf.poolPtr, surf.latchedSlot);
  if (slotPtr == 0) return KERR_INVAL;
  let slot: MediaBufferSlot = (slotPtr as MediaBufferSlot);
  if (slot.dataPtr == 0) return KERR_INVAL;
  let copyBytes: i32 = surf.strideBytes * surf.height;
  if (copyBytes > slot.byteSize) copyBytes = slot.byteSize;
  if (dstCap < copyBytes) return KERR_NOSPC;
  memCopy(dstPtr, slot.dataPtr, copyBytes);
  cap.framesCaptured = cap.framesCaptured + (1i64);
  return copyBytes;
}

export function presentCaptureGraphProducerCallback(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: MediaNodeCallArgs = (argsPtr as MediaNodeCallArgs);
  if (a.nodePtr == 0 || a.outPtr == 0 || a.outBytes <= 0) return KERR_INVAL;
  let n: MediaNode = (a.nodePtr as MediaNode);
  if (n.userDataPtr == 0) return KERR_INVAL;
  let cap: PresentCaptureSource = (n.userDataPtr as PresentCaptureSource);
  let rc: i32 = presentCaptureReadFrame(n.userDataPtr, cap.authorizedToken, a.outPtr, a.outBytes);
  return rc if rc < 0 else KERR_OK;
}
