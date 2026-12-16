// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 0 Contract Test: Typed @view enums, SoA SceneIr, and GFX1+TEX1+SHD1 command buffer.

import { stdArenaInit } from "../std/alloc/arena";
import { packRgba8Bytes } from "../std/gfx/math";
import {
  GFX_BACKEND_VULKAN,
  GFX_BLEND_NONE,
  GFX_CULL_BACK,
  GFX_FMT_DEPTH32F,
  GFX_FMT_R32U,
  GFX_FMT_RGBA8,
  GFX_TEX_SLOT_ALBEDO,
  GFX_TOPO_TRIANGLES,
  gfxCmdBeginPass,
  gfxCmdEndPass,
  gfxCmdSetPipeline,
  gfxCmdSetShader,
  gfxCmdSetTextureSlot,
  gfxCmdSetViewport,
  gfxCreateDevice,
  gfxCreateEncoder,
  gfxCreatePipeline,
  gfxCreateShader,
  gfxCreateTexture,
} from "../std/gfx/rhi";
import { gfxVulkanWriteCmdBuf } from "../std/gfx/backend_vulkan";
import {
  Crossing,
  D2_FLAG_JUMP_3D,
  GeomKind,
  IconKind,
  MAT_FLAG_WATER,
  Router,
  VrGrab,
} from "../std/gfx/view";
import {
  SceneEntity,
  SceneMaterial,
  SceneRoute,
  sceneIrAddCameraStop,
  sceneIrAddEntity,
  sceneIrAddMaterial,
  sceneIrAddRoute,
  sceneIrCreate,
  sceneIrGetEntity,
  sceneIrGetMaterial,
  sceneIrGetRoute,
} from "../std/gfx/scene_ir";

export fn runPhase0Test(): i32 {
  stdArenaInit(64);

  let irPtr: usize = sceneIrCreate();
  if (irPtr == 0) return 1;

  let matId: i32 = sceneIrAddMaterial(irPtr, 0x16a34a, 0.7 as f32, 0.35 as f32, MAT_FLAG_WATER);
  if (matId != 1) return 2;
  let mat: SceneMaterial = changetype<SceneMaterial>(sceneIrGetMaterial(irPtr, matId));
  if (mat.albedoRgba != 0x16a34a || mat.flags != MAT_FLAG_WATER) return 3;

  let entId: i32 = sceneIrAddEntity(irPtr, "VLV-160102" as usize, 10, 204, 0);
  if (entId != 1) return 4;
  let ent: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(irPtr, entId));
  ent.d2X = 520.0 as f32;
  ent.d2Y = 410.0 as f32;
  ent.d2Flags = D2_FLAG_JUMP_3D;
  ent.iconKind = IconKind.GateValve as i32;
  ent.geomKind = GeomKind.HandwheelValve as i32;
  ent.matId = matId;
  ent.vrGrab = VrGrab.HingeY as i32;
  ent.camStopId = sceneIrAddCameraStop(
    irPtr,
    16.2 as f32,
    1.5 as f32,
    6.0 as f32,
    14.8 as f32,
    0.9 as f32,
    4.2 as f32,
    60.0 as f32
  );
  if (ent.camStopId != 1) return 5;

  let routeId: i32 = sceneIrAddRoute(
    irPtr,
    1,
    1,
    204,
    Router.Orthogonal as i32,
    Crossing.SolderDot as i32,
    0.25 as f32,
    1.8 as f32
  );
  if (routeId != 1) return 6;
  let rt: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(irPtr, routeId));
  if (rt.routerKind != (Router.Orthogonal as i32) || rt.crossingKind != (Crossing.SolderDot as i32)) return 7;

  // Build GFX1 + TEX1 + SHD1 command buffer
  let dev: usize = gfxCreateDevice(GFX_BACKEND_VULKAN, 128, 128);
  if (dev == 0) return 8;
  let enc: usize = gfxCreateEncoder(32);
  let pipe: i32 = gfxCreatePipeline(dev, GFX_TOPO_TRIANGLES, GFX_BLEND_NONE, GFX_CULL_BACK, 1);
  let texAlb: i32 = gfxCreateTexture(dev, 2, 2, GFX_FMT_RGBA8);
  let texDepth: i32 = gfxCreateTexture(dev, 2, 2, GFX_FMT_DEPTH32F);
  let texPick: i32 = gfxCreateTexture(dev, 2, 2, GFX_FMT_R32U);
  if (texAlb <= 0 || texDepth <= 0 || texPick <= 0) return 9;

  let shId: i32 = gfxCreateShader(dev, "VERT0" as usize, 5, "FRAG0" as usize, 5);
  if (shId != 1) return 10;

  let bg: i32 = packRgba8Bytes(15, 23, 42, 255);
  gfxCmdBeginPass(enc, bg, 1.0 as f32, 0);
  gfxCmdSetViewport(enc, 0, 0, 128, 128);
  gfxCmdSetPipeline(enc, pipe);
  gfxCmdSetShader(enc, shId);
  gfxCmdSetTextureSlot(enc, GFX_TEX_SLOT_ALBEDO, texAlb);
  gfxCmdEndPass(enc);

  if (gfxVulkanWriteCmdBuf(dev, enc, "dist/tmp_gfx_phase0.gfxcmd" as usize, 26) != 0) return 11;
  return 0;
}
