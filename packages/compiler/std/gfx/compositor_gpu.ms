// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Copy GPU Compositor Bridge connecting std/present & std/media to std/gfx RHI/2D.

import { stdAlloc } from "../alloc/arena";
import { KERR_INVAL, KERR_OK, memZero } from "../sys/core/types";
import { MediaClock, mediaClockAdvance, mediaClockStepFrame } from "../media/clock";
import { MediaBufferSlot, mediaPoolSlotPtr } from "../media/pool";
import {
  PresentNode,
  PresentScene,
  PresentSurface,
  SCENE_NODE_DIRTY,
  presentSceneBuildDrawOrder,
  presentSceneClearDamage,
  presentSceneNodePtr,
  presentSceneSurfacePtr,
  presentSceneWorldPos,
} from "../present/scene";
import { PresentCompositor } from "../present/compositor";
import {
  GFX_FMT_RGBA8,
  GFX_TEX_EXTERNAL,
  GfxTexture,
  gfxDeviceGetTexture,
  gfxImportExternalTexture,
} from "./rhi";
import {
  gfx2dBegin,
  gfx2dCreate,
  gfx2dDrawTexturedRect,
  gfx2dEncoder,
  gfx2dFlush,
} from "./gfx2d";

export struct GfxPresentBridge {
  devPtr: usize;
  gfx2dPtr: usize;
  surfTexIds: usize;
  maxSurfaces: i32;
}

export fn gfxPresentBridgeCreate(devPtr: usize, maxSurfaces: i32): usize {
  if (devPtr == 0) return 0;
  let cap: i32 = maxSurfaces > 0 ? maxSurfaces : 64;
  let gfx2dPtr: usize = gfx2dCreate(devPtr, cap);
  if (gfx2dPtr == 0) return 0;

  let bridgePtr: usize = stdAlloc(sizeof(GfxPresentBridge) as i32);
  if (bridgePtr == 0) return 0;

  let texIdsBytes: i32 = cap * 4;
  let surfTexIds: usize = stdAlloc(texIdsBytes);
  if (surfTexIds == 0) return 0;
  memZero(surfTexIds, texIdsBytes);

  let b: GfxPresentBridge = changetype<GfxPresentBridge>(bridgePtr);
  b.devPtr = devPtr;
  b.gfx2dPtr = gfx2dPtr;
  b.surfTexIds = surfTexIds;
  b.maxSurfaces = cap;
  return bridgePtr;
}

export fn gfxPresentBridgeCompose(bridgePtr: usize, compPtr: usize, nowNs: i64): i32 {
  if (bridgePtr == 0 || compPtr == 0) return KERR_INVAL;
  let b: GfxPresentBridge = changetype<GfxPresentBridge>(bridgePtr);
  let c: PresentCompositor = changetype<PresentCompositor>(compPtr);
  if (b.devPtr == 0 || b.gfx2dPtr == 0 || c.scenePtr == 0) return KERR_INVAL;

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

  gfx2dBegin(b.gfx2dPtr, c.clearRgba8);

  let composedCount: i32 = 0;
  let drawCount: i32 = presentSceneBuildDrawOrder(c.scenePtr);
  for (let i: i32 = 0; i < drawCount; i += 1) {
    let nid: i32 = load<i32>(sc.orderPtr + ((i * 4) as usize));
    let np: usize = presentSceneNodePtr(c.scenePtr, nid);
    if (np == 0) continue;
    let n: PresentNode = changetype<PresentNode>(np);

    let sp: usize = presentSceneSurfacePtr(c.scenePtr, n.surfaceId);
    if (sp == 0) continue;
    let surf: PresentSurface = changetype<PresentSurface>(sp);
    if (surf.used == 0 || surf.latchedSlot < 0 || surf.poolPtr == 0) continue;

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

    let texId: i32 = 0;
    let canCache: bool = b.surfTexIds != 0 && n.surfaceId >= 0 && n.surfaceId < b.maxSurfaces;
    let texSlotPtr: usize = canCache ? (b.surfTexIds + ((n.surfaceId * 4) as usize)) : (0 as usize);
    if (canCache) {
      texId = load<i32>(texSlotPtr);
      if (texId > 0) {
        let texPtr: usize = gfxDeviceGetTexture(b.devPtr, texId);
        if (texPtr != 0) {
          if (surf.width <= 0 || surf.height <= 0) continue;
          let tex: GfxTexture = changetype<GfxTexture>(texPtr);
          tex.width = surf.width;
          tex.height = surf.height;
          tex.format = GFX_FMT_RGBA8 | GFX_TEX_EXTERNAL;
          tex.dataPtr = slot.dataPtr;
        } else {
          texId = 0;
        }
      }
    }
    if (texId <= 0) {
      texId = gfxImportExternalTexture(
        b.devPtr,
        surf.width,
        surf.height,
        GFX_FMT_RGBA8,
        slot.dataPtr
      );
      if (texId <= 0) continue;
      if (canCache) {
        store<i32>(texSlotPtr, texId);
      }
    }

    let op: i32 = n.opacity < 0 ? 0 : (n.opacity > 255 ? 255 : n.opacity);
    let alpha: f32 = (op as f32) / (255.0 as f32);
    if (alpha < (0.0 as f32)) alpha = 0.0 as f32;
    if (alpha > (1.0 as f32)) alpha = 1.0 as f32;

    let zero: f32 = 0.0 as f32;
    let one: f32 = 1.0 as f32;
    gfx2dDrawTexturedRect(
      b.gfx2dPtr,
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
    composedCount += 1;
  }

  gfx2dFlush(b.gfx2dPtr);
  presentSceneClearDamage(c.scenePtr);
  if (c.clockPtr != 0) {
    mediaClockStepFrame(c.clockPtr);
  }
  c.framesComposed = c.framesComposed + (1 as i64);
  return composedCount;
}

export fn gfxPresentBridgeEncoder(bridgePtr: usize): usize {
  if (bridgePtr == 0) return 0;
  let b: GfxPresentBridge = changetype<GfxPresentBridge>(bridgePtr);
  return gfx2dEncoder(b.gfx2dPtr);
}
