// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Copy Damage-Aware Presentation Compositor with Release Fence Signaling.
// Zero-allocation: operates strictly on caller-provided framebuffers and MediaBufferPools.

import { KERR_INVAL, KERR_OK, KERR_PERM } from "../sys/core/types";
import { notifSignal } from "../sys/micro/ipc";
import {
  GFX_FMT_RGBA8,
  GfxTexture,
  gfxDeviceGetTexture,
  gfxImportExternalTexture,
} from "../gfx/rhi";
import { gfx2dBegin, gfx2dDrawTexturedRect, gfx2dFlush } from "../gfx/gfx2d";
import { MediaClock, mediaClockAdvance, mediaClockStepFrame } from "../media/clock";
import {
  MediaBufferSlot,
  mediaPoolAcquireConsume,
  mediaPoolReleaseConsume,
  mediaPoolSlotPtr,
} from "../media/pool";
import {
  PresentNode,
  PresentScene,
  PresentSurface,
  SCENE_NODE_DIRTY,
  SCENE_NODE_OPAQUE,
  presentSceneBuildDrawOrder,
  presentSceneClearDamage,
  presentSceneMarkSurfaceDirty,
  presentSceneNodePtr,
  presentSceneSurfacePtr,
  presentSceneWorldPos,
} from "./scene";

export struct PresentCompositor {
  scenePtr: usize;
  clockPtr: usize;
  dstPtr: usize;
  dstWidth: i32;
  dstHeight: i32;
  dstStride: i32;
  clearRgba8: i32;
  _pad0: i32;
  framesComposed: i64;
  framesSkipped: i64;
  schedPtr: usize;
  scratchWx: i32;
  scratchWy: i32;
}

export fn presentCompositorInit(
  compPtr: usize,
  scenePtr: usize,
  clockPtr: usize,
  dstPtr: usize,
  dstWidth: i32,
  dstHeight: i32,
  dstStride: i32,
  clearRgba8: i32,
  schedPtr: usize
): i32 {
  if (compPtr == 0 || scenePtr == 0 || dstPtr == 0 || dstWidth <= 0 || dstHeight <= 0 || dstStride <= 0) {
    return KERR_INVAL;
  }
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  c.scenePtr = scenePtr;
  c.clockPtr = clockPtr;
  c.dstPtr = dstPtr;
  c.dstWidth = dstWidth;
  c.dstHeight = dstHeight;
  c.dstStride = dstStride;
  c.clearRgba8 = clearRgba8;
  c._pad0 = 0;
  c.framesComposed = 0 as i64;
  c.framesSkipped = 0 as i64;
  c.schedPtr = schedPtr;
  return KERR_OK;
}

export fn presentCompositorSetTarget(
  compPtr: usize,
  dstPtr: usize,
  dstWidth: i32,
  dstHeight: i32,
  dstStride: i32
): i32 {
  if (compPtr == 0 || dstPtr == 0 || dstWidth <= 0 || dstHeight <= 0 || dstStride <= 0) {
    return KERR_INVAL;
  }
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  c.dstPtr = dstPtr;
  c.dstWidth = dstWidth;
  c.dstHeight = dstHeight;
  c.dstStride = dstStride;
  return KERR_OK;
}

export fn presentCompositorCommitSurface(
  compPtr: usize,
  surfaceId: i32,
  ownerToken: i64,
  poolPtr: usize,
  slotIdx: i32,
  releaseNotifPtr: usize
): i32 {
  if (compPtr == 0 || poolPtr == 0) return KERR_INVAL;
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  let sp: usize = presentSceneSurfacePtr(c.scenePtr, surfaceId);
  if (sp == 0) return KERR_INVAL;
  let surf: PresentSurface = changetype<PresentSurface>(sp);
  if (surf.used == 0) return KERR_INVAL;
  if (surf.ownerToken != ownerToken) return KERR_PERM;

  let dataPtr: usize = mediaPoolAcquireConsume(poolPtr, slotIdx);
  if (dataPtr == 0) return KERR_INVAL;

  // Release previously latched slot and signal its release fence if last consumer.
  let oldSlot: i32 = surf.latchedSlot;
  let oldPool: usize = surf.poolPtr;
  let oldNotif: usize = surf.releaseNotifPtr;
  if (oldSlot >= 0 && oldPool != 0) {
    let relRc: i32 = mediaPoolReleaseConsume(oldPool, oldSlot);
    if (relRc == 1 && oldNotif != 0) {
      notifSignal(c.schedPtr, oldNotif, 1 as i64);
    }
  }

  surf.poolPtr = poolPtr;
  surf.latchedSlot = slotIdx;
  surf.releaseNotifPtr = releaseNotifPtr;
  surf.commitCount = surf.commitCount + (1 as i64);

  presentSceneMarkSurfaceDirty(c.scenePtr, surfaceId);
  return KERR_OK;
}

function clampI32(v: i32, lo: i32, hi: i32): i32 {
  return v < lo ? lo : (v > hi ? hi : v);
}

function blendRgba8(dst: i32, src: i32, opacity255: i32): i32 {
  let saByte: i32 = (src >> 24) & 255;
  let effA: i32 = (saByte * opacity255 + 127) / 255;
  if (effA <= 0) return dst;
  if (effA >= 255) return src;

  let sr: i32 = src & 255;
  let sg: i32 = (src >> 8) & 255;
  let sb: i32 = (src >> 16) & 255;

  let dr: i32 = dst & 255;
  let dg: i32 = (dst >> 8) & 255;
  let db: i32 = (dst >> 16) & 255;
  let da: i32 = (dst >> 24) & 255;

  let invA: i32 = 255 - effA;
  let outR: i32 = clampI32((sr * effA + dr * invA + 127) / 255, 0, 255);
  let outG: i32 = clampI32((sg * effA + dg * invA + 127) / 255, 0, 255);
  let outB: i32 = clampI32((sb * effA + db * invA + 127) / 255, 0, 255);
  let outA: i32 = clampI32(effA + (da * invA + 127) / 255, 0, 255);
  return outR | (outG << 8) | (outB << 16) | (outA << 24);
}

export fn presentCompositorComposeFrame(compPtr: usize, nowNs: i64): i32 {
  if (compPtr == 0) return KERR_INVAL;
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  let sc: PresentScene = changetype<PresentScene>(c.scenePtr);

  if (c.clockPtr != 0) {
    let clk: MediaClock = changetype<MediaClock>(c.clockPtr);
    if (nowNs > clk.nowNs) {
      mediaClockAdvance(c.clockPtr, nowNs - clk.nowNs);
    }
  }

  if (sc.damageDirty == 0) {
    c.framesSkipped = c.framesSkipped + (1 as i64);
    return 0;
  }

  let dx0: i32 = clampI32(sc.dmgX0, 0, c.dstWidth);
  let dy0: i32 = clampI32(sc.dmgY0, 0, c.dstHeight);
  let dx1: i32 = clampI32(sc.dmgX1, 0, c.dstWidth);
  let dy1: i32 = clampI32(sc.dmgY1, 0, c.dstHeight);

  if (dx0 >= dx1 || dy0 >= dy1) {
    presentSceneClearDamage(c.scenePtr);
    c.framesSkipped = c.framesSkipped + (1 as i64);
    return 0;
  }

  // Clear damaged region
  for (let y: i32 = dy0; y < dy1; y++) {
    let rowBase: usize = c.dstPtr + ((y * c.dstStride) as usize);
    for (let x: i32 = dx0; x < dx1; x++) {
      store<i32>(rowBase + ((x * 4) as usize), c.clearRgba8);
    }
  }

  let drawCount: i32 = presentSceneBuildDrawOrder(c.scenePtr);
  for (let i: i32 = 0; i < drawCount; i++) {
    let nid: i32 = load<i32>(sc.orderPtr + ((i * 4) as usize));
    let n: PresentNode = changetype<PresentNode>(presentSceneNodePtr(c.scenePtr, nid));
    let sp: usize = presentSceneSurfacePtr(c.scenePtr, n.surfaceId);
    if (sp == 0) continue;
    let surf: PresentSurface = changetype<PresentSurface>(sp);
    if (surf.latchedSlot < 0 || surf.poolPtr == 0) continue;

    let slotPtr: usize = mediaPoolSlotPtr(surf.poolPtr, surf.latchedSlot);
    if (slotPtr == 0) continue;
    let slot: MediaBufferSlot = changetype<MediaBufferSlot>(slotPtr);
    if (slot.dataPtr == 0) continue;

    let wx: i32 = n.x;
    let wy: i32 = n.y;
    if (presentSceneWorldPos(c.scenePtr, nid, &c.scratchWx, &c.scratchWy) == KERR_OK) {
      wx = c.scratchWx;
      wy = c.scratchWy;
    }

    let rx0: i32 = wx > dx0 ? wx : dx0;
    let ry0: i32 = wy > dy0 ? wy : dy0;
    let nx1: i32 = wx + n.width;
    let ny1: i32 = wy + n.height;
    let rx1: i32 = nx1 < dx1 ? nx1 : dx1;
    let ry1: i32 = ny1 < dy1 ? ny1 : dy1;

    // Optional node clip rect (active when clipW > 0 && clipH > 0)
    if (n.clipW > 0 && n.clipH > 0) {
      if (n.clipX > rx0) rx0 = n.clipX;
      if (n.clipY > ry0) ry0 = n.clipY;
      let cx1: i32 = n.clipX + n.clipW;
      let cy1: i32 = n.clipY + n.clipH;
      if (cx1 < rx1) rx1 = cx1;
      if (cy1 < ry1) ry1 = cy1;
    }

    // Clamp to surface bounds
    let sx1: i32 = wx + surf.width;
    let sy1: i32 = wy + surf.height;
    if (sx1 < rx1) rx1 = sx1;
    if (sy1 < ry1) ry1 = sy1;

    if (rx0 >= rx1 || ry0 >= ry1) {
      n.flags = n.flags & ~SCENE_NODE_DIRTY;
      continue;
    }

    let isOpaqueFast: bool =
      (n.flags & SCENE_NODE_OPAQUE) != 0 && n.opacity >= 255;

    for (let y: i32 = ry0; y < ry1; y++) {
      let sy: i32 = y - wy;
      let srcRow: usize = slot.dataPtr + ((sy * surf.strideBytes) as usize);
      let dstRow: usize = c.dstPtr + ((y * c.dstStride) as usize);
      if (isOpaqueFast) {
        for (let x: i32 = rx0; x < rx1; x++) {
          let sx: i32 = x - wx;
          let px: i32 = load<i32>(srcRow + ((sx * 4) as usize));
          store<i32>(dstRow + ((x * 4) as usize), px);
        }
      } else {
        for (let x: i32 = rx0; x < rx1; x++) {
          let sx: i32 = x - wx;
          let srcPx: i32 = load<i32>(srcRow + ((sx * 4) as usize));
          let dstOff: usize = (x * 4) as usize;
          let dstPx: i32 = load<i32>(dstRow + dstOff);
          store<i32>(dstRow + dstOff, blendRgba8(dstPx, srcPx, n.opacity));
        }
      }
    }

    n.flags = n.flags & ~SCENE_NODE_DIRTY;
  }

  presentSceneClearDamage(c.scenePtr);
  if (c.clockPtr != 0) {
    mediaClockStepFrame(c.clockPtr);
  }
  c.framesComposed = c.framesComposed + (1 as i64);
  return 1;
}

export fn presentCompositorImportSurfaceTexture(
  compPtr: usize,
  devPtr: usize,
  surfaceId: i32
): i32 {
  if (compPtr == 0 || devPtr == 0) return KERR_INVAL;
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  let sp: usize = presentSceneSurfacePtr(c.scenePtr, surfaceId);
  if (sp == 0) return KERR_INVAL;
  let surf: PresentSurface = changetype<PresentSurface>(sp);
  if (surf.used == 0 || surf.latchedSlot < 0 || surf.poolPtr == 0) return KERR_INVAL;
  let slotPtr: usize = mediaPoolSlotPtr(surf.poolPtr, surf.latchedSlot);
  if (slotPtr == 0) return KERR_INVAL;
  let slot: MediaBufferSlot = changetype<MediaBufferSlot>(slotPtr);
  if (slot.dataPtr == 0) return KERR_INVAL;

  if (surf.gfxTexId > 0) {
    let existingPtr: usize = gfxDeviceGetTexture(devPtr, surf.gfxTexId);
    if (existingPtr != 0) {
      let tex: GfxTexture = changetype<GfxTexture>(existingPtr);
      tex.width = surf.width;
      tex.height = surf.height;
      tex.dataPtr = slot.dataPtr;
      return surf.gfxTexId;
    }
  }

  let texId: i32 = gfxImportExternalTexture(
    devPtr, surf.width, surf.height, GFX_FMT_RGBA8, slot.dataPtr
  );
  if (texId <= 0) return KERR_INVAL;
  surf.gfxTexId = texId;
  return texId;
}

export fn presentCompositorComposeGfx(
  compPtr: usize,
  devPtr: usize,
  g2dPtr: usize,
  nowNs: i64
): i32 {
  if (compPtr == 0 || devPtr == 0 || g2dPtr == 0) return KERR_INVAL;
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  let sc: PresentScene = changetype<PresentScene>(c.scenePtr);

  if (c.clockPtr != 0) {
    let clk: MediaClock = changetype<MediaClock>(c.clockPtr);
    if (nowNs > clk.nowNs) {
      mediaClockAdvance(c.clockPtr, nowNs - clk.nowNs);
    }
  }

  if (sc.damageDirty == 0) {
    c.framesSkipped = c.framesSkipped + (1 as i64);
    return 0;
  }

  gfx2dBegin(g2dPtr, c.clearRgba8);

  let drawCount: i32 = presentSceneBuildDrawOrder(c.scenePtr);
  for (let i: i32 = 0; i < drawCount; i++) {
    let nid: i32 = load<i32>(sc.orderPtr + ((i * 4) as usize));
    let n: PresentNode = changetype<PresentNode>(presentSceneNodePtr(c.scenePtr, nid));
    let texId: i32 = presentCompositorImportSurfaceTexture(compPtr, devPtr, n.surfaceId);
    if (texId <= 0) continue;

    let wx: i32 = n.x;
    let wy: i32 = n.y;
    if (presentSceneWorldPos(c.scenePtr, nid, &c.scratchWx, &c.scratchWy) == KERR_OK) {
      wx = c.scratchWx;
      wy = c.scratchWy;
    }

    let alpha: f32 = (n.opacity as f32) / (255.0 as f32);
    let one: f32 = 1.0 as f32;
    let zero: f32 = 0.0 as f32;
    gfx2dDrawTexturedRect(
      g2dPtr,
      texId,
      wx as f32,
      wy as f32,
      n.width as f32,
      n.height as f32,
      zero,
      zero,
      one,
      one,
      one,
      one,
      one,
      alpha
    );
    n.flags = n.flags & ~SCENE_NODE_DIRTY;
  }

  gfx2dFlush(g2dPtr);
  presentSceneClearDamage(c.scenePtr);
  if (c.clockPtr != 0) {
    mediaClockStepFrame(c.clockPtr);
  }
  c.framesComposed = c.framesComposed + (1 as i64);
  return 1;
}
