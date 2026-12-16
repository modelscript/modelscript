// SPDX-License-Identifier: AGPL-3.0-or-later
// Test driver for std/gfx/scene_lower.ms: SceneIr -> GfxEncoder -> GFX1+TEX1+SHD1.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { MATH_PI } from "../std/math/elementary";
import { gfxVulkanSerializeCmdBuf, GFX1_MAGIC } from "../std/gfx/backend_vulkan";
import { mat4LookAt, mat4Mul, mat4New, mat4Perspective, packRgba8Bytes } from "../std/gfx/math";
import {
  GFX_BACKEND_VULKAN,
  GFX_FMT_RGBA8,
  gfxCreateDevice,
  gfxCreateEncoder,
  gfxCreateShader,
  gfxCreateTexture,
} from "../std/gfx/rhi";
import {
  GeomKind,
  MAT_FLAG_WATER,
  MAT_FLAG_XRAY,
  Crossing,
  Router,
  VrGrab,
} from "../std/gfx/view";
import {
  SceneEntity,
  SceneMaterial,
  sceneIrAddCameraStop,
  sceneIrAddEntity,
  sceneIrAddMaterial,
  sceneIrAddRoute,
  sceneIrCreate,
  sceneIrGetEntity,
  sceneIrGetMaterial,
} from "../std/gfx/scene_ir";
import { sceneLowerFrame } from "../std/gfx/scene_lower";

let gCmdPtr: usize = 0;
let gCmdLen: i32 = 0;
let gDrawCount: i32 = 0;

export fn getCmdBufPtr(): usize {
  return gCmdPtr;
}

export fn getCmdBufLen(): i32 {
  return gCmdLen;
}

export fn getDrawCount(): i32 {
  return gDrawCount;
}

export fn runSceneLowerTest(): i32 {
  stdArenaInit(64);

  let scPtr: usize = sceneIrCreate();
  if (scPtr == 0) return 1;

  let dev: usize = gfxCreateDevice(GFX_BACKEND_VULKAN, 256, 256);
  if (dev == 0) return 2;
  let enc: usize = gfxCreateEncoder(64);
  if (enc == 0) return 3;

  let texAlb: i32 = gfxCreateTexture(dev, 2, 2, GFX_FMT_RGBA8);
  if (texAlb <= 0) return 4;

  let shId: i32 = gfxCreateShader(dev, "VERT_PBR" as usize, 8, "FRAG_PBR" as usize, 8);
  if (shId != 1) return 5;

  let mat1Id: i32 = sceneIrAddMaterial(
    scPtr,
    0x16a34a,
    0.7 as f32,
    0.35 as f32,
    MAT_FLAG_WATER | MAT_FLAG_XRAY
  );
  if (mat1Id != 1) return 6;
  let mat1: SceneMaterial = changetype<SceneMaterial>(sceneIrGetMaterial(scPtr, mat1Id));
  mat1.albedoTexId = texAlb;

  let mat2Id: i32 = sceneIrAddMaterial(
    scPtr,
    packRgba8Bytes(200, 120, 40, 255),
    0.2 as f32,
    0.8 as f32,
    0
  );
  if (mat2Id != 2) return 7;

  let ent1Id: i32 = sceneIrAddEntity(scPtr, "VLV-160102" as usize, 10, 204, 0);
  if (ent1Id != 1) return 8;
  let ent1: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, ent1Id));
  ent1.d3PosX = 2.0 as f32;
  ent1.d3PosY = 1.0 as f32;
  ent1.d3PosZ = 0.0 as f32;
  ent1.d3RotY = 0.5 as f32;
  ent1.d3ScaleX = 1.5 as f32;
  ent1.d3ScaleY = 1.0 as f32;
  ent1.d3ScaleZ = 1.0 as f32;
  ent1.geomKind = GeomKind.HandwheelValve as i32;
  ent1.matId = mat1Id;
  ent1.vrGrab = VrGrab.HingeY as i32;

  let ent2Id: i32 = sceneIrAddEntity(scPtr, "PMP-101" as usize, 7, 204, 0);
  if (ent2Id != 2) return 9;
  let ent2: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, ent2Id));
  ent2.d3PosX = -2.0 as f32;
  ent2.d3PosY = 0.0 as f32;
  ent2.d3PosZ = 1.0 as f32;
  ent2.d3ScaleX = 1.0 as f32;
  ent2.d3ScaleY = 2.0 as f32;
  ent2.d3ScaleZ = 1.0 as f32;
  ent2.geomKind = GeomKind.PumpFlanged as i32;
  ent2.matId = mat2Id;

  let camId: i32 = sceneIrAddCameraStop(
    scPtr,
    6.0 as f32,
    4.0 as f32,
    8.0 as f32,
    0.0 as f32,
    0.5 as f32,
    0.0 as f32,
    60.0 as f32
  );
  if (camId != 1) return 10;

  let routeId: i32 = sceneIrAddRoute(
    scPtr,
    ent1Id,
    ent2Id,
    204,
    Router.Orthogonal as i32,
    Crossing.None as i32,
    0.25 as f32,
    1.8 as f32
  );
  if (routeId != 1) return 11;

  let projMat: usize = mat4New();
  let viewMat: usize = mat4New();
  let viewProjMat: usize = mat4New();
  let fovRad: f32 = (60.0 * MATH_PI / 180.0) as f32;
  mat4Perspective(projMat, fovRad, 1.0 as f32, 0.1 as f32, 100.0 as f32);
  mat4LookAt(
    viewMat,
    6.0 as f32,
    4.0 as f32,
    8.0 as f32,
    0.0 as f32,
    0.5 as f32,
    0.0 as f32,
    0.0 as f32,
    1.0 as f32,
    0.0 as f32
  );
  mat4Mul(viewProjMat, projMat, viewMat);

  let clearBg: i32 = packRgba8Bytes(15, 23, 42, 255);
  let draws: i32 = sceneLowerFrame(
    dev,
    enc,
    scPtr,
    viewProjMat,
    shId,
    clearBg,
    0,
    0,
    256,
    256,
    1.25 as f32
  );
  gDrawCount = draws;
  if (draws != 3) return 12;

  let lenBox: usize = stdAlloc(4);
  let bufPtr: usize = gfxVulkanSerializeCmdBuf(dev, enc, lenBox);
  if (bufPtr == 0) return 13;
  let bufLen: i32 = load<i32>(lenBox);
  if (bufLen <= 16) return 14;
  if (load<i32>(bufPtr) != GFX1_MAGIC) return 15;

  gCmdPtr = bufPtr;
  gCmdLen = bufLen;
  return 0;
}
