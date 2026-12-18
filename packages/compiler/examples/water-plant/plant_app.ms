// SPDX-License-Identifier: AGPL-3.0-or-later
// Native GFX1 Water Treatment Plant Application (PBR / X-Ray / VR Stereo / Hydraulics / 2D P&ID Sync).

import { stdAlloc, stdArenaInit, stdArenaMark, stdArenaReset } from "../../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import {
  absF32,
  asinF64,
  atan2F64,
  clampF32,
  clampF64,
  cosF32,
  MATH_PI,
  sinF32,
  sqrtF32,
} from "../../std/math/elementary";
import { host_write_file } from "../../stage0/arena";
import {
  GFX_BACKEND_VULKAN,
  GFX_BLEND_ALPHA,
  GFX_BLEND_NONE,
  GFX_BUF_INDEX,
  GFX_BUF_UNIFORM,
  GFX_BUF_VERTEX,
  GFX_CULL_BACK,
  GFX_CULL_NONE,
  GFX_TOPO_LINES,
  GFX_TOPO_TRIANGLES,
  GFX_UBO_PBR_STRIDE,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCmdBeginPass,
  gfxCmdDraw,
  gfxCmdDrawIndexed,
  gfxCmdEndPass,
  gfxCmdSetIndexBuffer,
  gfxCmdSetPipeline,
  gfxCmdSetTexture,
  gfxCmdSetUniform,
  gfxCmdSetVertexBuffer,
  gfxCmdSetViewport,
  gfxCreateBuffer,
  gfxCreateDevice,
  gfxCreateEncoder,
  gfxCreatePipeline,
  gfxCreateShader,
  gfxCmdSetShader,
  gfxEncoderReset,
  gfxWriteVertex,
} from "../../std/platform/gfx/rhi";
import {
  mat4Copy,
  mat4Identity,
  mat4Mul,
  mat4New,
  mat4Ortho,
  mat4Perspective,
  mat4RotateX,
  mat4RotateY,
  mat4RotateZ,
  mat4Scale,
  mat4Translate,
  packRgba8Bytes,
} from "../../std/platform/gfx/math";
import { Gfx2d, gfx2dCreate, gfx2dDrawText, gfx2dFillRect } from "../../std/platform/gfx/gfx2d";
import { GfxMesh } from "../../std/platform/gfx/gfx3d";
import {
  geomCreateCylinder,
  geomCreateFlangedPump,
  geomCreateHandwheelValve,
  geomCreateOpenBasin,
  geomCreatePipePolyline,
  geomCreateRibbedTank,
  geomCreateStairsAndHandrail,
} from "../../std/platform/gfx/geom3d";
import { hdrGenerateSkyTexture } from "../../std/platform/gfx/hdr";
import { Crossing, D2_FLAG_JUMP_3D, GeomKind, IconKind, Router, VrGrab } from "../../std/platform/gfx/view";
import {
  SceneEntity,
  SceneIr,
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
} from "../../std/platform/gfx/scene_ir";
import { PidView2d, pid2dCreateView, pid2dHitTest, pid2dRenderSheet } from "../../std/platform/gfx/pid2d";
import {
  PlantSyncState,
  syncCreate,
  syncOnClick2dEntity,
  syncStepCameraFlight,
} from "../../std/platform/gfx/sync";
import {
  WALK_MODE_FLY,
  WALK_MODE_WALK,
  WalkController,
  walkBuildViewMatrix,
  walkCreate,
  walkStartTour,
  walkStep,
  walkStepTour,
} from "../../std/platform/gfx/walkthrough";
import {
  vrApplyViewportForEye,
  vrComputeEyeMatrices,
  vrCreateStereoRig,
  vrSolveGrabConstraint,
} from "../../std/platform/gfx/vr";
import { animUpdateHydraulics } from "../../std/platform/gfx/animate";
import { gfxVulkanSerializeCmdBuf, gfxVulkanWriteCmdBuf } from "../../std/platform/gfx/backend_vulkan";
import {
  HeadLossFormula,
  PipeId,
  PipeNodeId,
  PipeNodeKind,
  WaterNetworkSolver,
  waterNetworkSolverNew,
} from "../../std/domain/fluids/fluids-biochem-em";

const MAX_UBO_SLOTS: i32 = 128;
const MAX_ENTITIES: i32 = 128;
const MAX_ROUTES: i32 = 128;

// Global runtime handles
let gInitialized: i32 = 0;
let gDefaultSceneActive: i32 = 0;
let gWidth: i32 = 320;
let gHeight: i32 = 240;

let gDevPtr: usize = 0;
let gEncPtr: usize = 0;
let gScPtr: usize = 0;
let gCtrlPtr: usize = 0;
let gSyncPtr: usize = 0;
let gVrRigPtr: usize = 0;
let gPidViewPtr: usize = 0;
let gGfx2dPtr: usize = 0;
let gPoolPtr: usize = 0;
let gSolverPtr: usize = 0;

let gPipeSolidId: i32 = 0;
let gPipeXrayId: i32 = 0;
let gPipe2dTriId: i32 = 0;
let gPipe2dLineId: i32 = 0;
let gUboId: i32 = 0;
let gUboBase: usize = 0;
let gUboSlot: i32 = 0;
let gPidUboId: i32 = 0;
let gSkyTexId: i32 = 0;

// Registered shader IDs (0=pbr, 1=water, 2=xray, 3=particles, 4=pick)
let gShaderPbrId: i32 = 0;
let gShaderWaterId: i32 = 0;
let gShaderXrayId: i32 = 0;
let gShaderParticlesId: i32 = 0;
let gShaderPickId: i32 = 0;

// Entity IDs
let gIntakePumpId: i32 = 0;
let gBasinId: i32 = 0;
let gPermeatePumpId: i32 = 0;
let gValveId: i32 = 0;
let gTankId: i32 = 0;
let gPrimaryRouteId: i32 = 0;

// Prebuilt & dynamic 3D meshes
let gPadMesh: usize = 0;
let gIntakePumpMesh: usize = 0;
let gBasinMesh: usize = 0;
let gBasinWaterMesh: usize = 0;
let gPermeatePumpMesh: usize = 0;
let gValveMesh: usize = 0;
let gTankMesh: usize = 0;
let gStairsMesh: usize = 0;
let gPipe0Mesh: usize = 0;
let gPipe1Mesh: usize = 0;
let gPipe2Mesh: usize = 0;
let gPipe3Mesh: usize = 0;
let gParticleBeadMesh: usize = 0;
let gEntityMeshesPtr: usize = 0;
let gEntityWaterMeshesPtr: usize = 0;
let gRouteMeshesPtr: usize = 0;

// State toggles
let gValveOpening: f32 = 0.85 as f32;
let gBuiltValveOpening: f32 = 0.85 as f32;
let gXrayMode: i32 = 0;
let gVrMode: i32 = 0;
let gPidVisible: i32 = 0;
let gActiveSheet: i32 = 204;
let gTimeSec: f32 = 0.0 as f32;

// Scratch matrices & vectors
let gProjMat: usize = 0;
let gViewMat: usize = 0;
let gViewProjMat: usize = 0;
let gModelMat: usize = 0;
let gMvpMat: usize = 0;
let gLightVpMat: usize = 0;
let gTmpMatA: usize = 0;
let gTmpMatB: usize = 0;
let gTmpT: usize = 0;
let gTmpS: usize = 0;
let gTmpRx: usize = 0;
let gTmpRy: usize = 0;
let gTmpRz: usize = 0;
let gHeadPosPtr: usize = 0;
let gTmpEyePtr: usize = 0;
let gTmpTgtPtr: usize = 0;
let gLenBoxPtr: usize = 0;

// Serialized GFX1 output buffer
let gSerMark: usize = 0;
let gCmdBufPtr: usize = 0;
let gCmdBufLen: i32 = 0;

function writeQuadIdx(iPtr: usize, iBase: i32, vBase: i32): void {
  store<i32>(iPtr + ((iBase * 4) as usize), vBase);
  store<i32>(iPtr + (((iBase + 1) * 4) as usize), vBase + 1);
  store<i32>(iPtr + (((iBase + 2) * 4) as usize), vBase + 2);
  store<i32>(iPtr + (((iBase + 3) * 4) as usize), vBase);
  store<i32>(iPtr + (((iBase + 4) * 4) as usize), vBase + 2);
  store<i32>(iPtr + (((iBase + 5) * 4) as usize), vBase + 3);
}

function createBoxMesh(
  devPtr: usize,
  sx: f32,
  sy: f32,
  sz: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): usize {
  if (devPtr == 0) return 0;
  let hx: f32 = sx * (0.5 as f32);
  let hy: f32 = sy * (0.5 as f32);
  let hz: f32 = sz * (0.5 as f32);
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  let meshPtr: usize = stdAlloc(sizeof(GfxMesh));
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  mesh.vertexCount = 24;
  mesh.indexCount = 36;
  mesh.vbufId = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, 24 * GFX_VERTEX_STRIDE);
  mesh.ibufId = gfxCreateBuffer(devPtr, GFX_BUF_INDEX, 36 * 4);

  let vPtr: usize = gfxBufferDataPtr(devPtr, mesh.vbufId);
  let iPtr: usize = gfxBufferDataPtr(devPtr, mesh.ibufId);

  // +Z Front
  gfxWriteVertex(vPtr, 0, -hx, -hy,  hz, zero, zero,  one, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 1,  hx, -hy,  hz, zero, zero,  one, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 2,  hx,  hy,  hz, zero, zero,  one, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 3, -hx,  hy,  hz, zero, zero,  one, r, g, b, a, zero, one);
  writeQuadIdx(iPtr, 0, 0);

  // -Z Back
  gfxWriteVertex(vPtr, 4,  hx, -hy, -hz, zero, zero, -one, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 5, -hx, -hy, -hz, zero, zero, -one, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 6, -hx,  hy, -hz, zero, zero, -one, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 7,  hx,  hy, -hz, zero, zero, -one, r, g, b, a, zero, one);
  writeQuadIdx(iPtr, 6, 4);

  // +X Right
  gfxWriteVertex(vPtr, 8,   hx, -hy,  hz,  one, zero, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 9,   hx, -hy, -hz,  one, zero, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 10,  hx,  hy, -hz,  one, zero, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 11,  hx,  hy,  hz,  one, zero, zero, r, g, b, a, zero, one);
  writeQuadIdx(iPtr, 12, 8);

  // -X Left
  gfxWriteVertex(vPtr, 12, -hx, -hy, -hz, -one, zero, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 13, -hx, -hy,  hz, -one, zero, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 14, -hx,  hy,  hz, -one, zero, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 15, -hx,  hy, -hz, -one, zero, zero, r, g, b, a, zero, one);
  writeQuadIdx(iPtr, 18, 12);

  // +Y Top
  gfxWriteVertex(vPtr, 16, -hx,  hy,  hz, zero,  one, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 17,  hx,  hy,  hz, zero,  one, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 18,  hx,  hy, -hz, zero,  one, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 19, -hx,  hy, -hz, zero,  one, zero, r, g, b, a, zero, one);
  writeQuadIdx(iPtr, 24, 16);

  // -Y Bottom
  gfxWriteVertex(vPtr, 20, -hx, -hy, -hz, zero, -one, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 21,  hx, -hy, -hz, zero, -one, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 22,  hx, -hy,  hz, zero, -one, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 23, -hx, -hy,  hz, zero, -one, zero, r, g, b, a, zero, one);
  writeQuadIdx(iPtr, 30, 20);

  return meshPtr;
}

function allocPipePts3d(
  nPts: i32,
  x0: f32, y0: f32, z0: f32,
  x1: f32, y1: f32, z1: f32,
  x2: f32, y2: f32, z2: f32,
  x3: f32, y3: f32, z3: f32
): usize {
  let ptrBuf: usize = stdAlloc(nPts * 12);
  store<f32>(ptrBuf + 0, x0);  store<f32>(ptrBuf + 4, y0);  store<f32>(ptrBuf + 8, z0);
  store<f32>(ptrBuf + 12, x1); store<f32>(ptrBuf + 16, y1); store<f32>(ptrBuf + 20, z1);
  if (nPts >= 3) {
    store<f32>(ptrBuf + 24, x2); store<f32>(ptrBuf + 28, y2); store<f32>(ptrBuf + 32, z2);
  }
  if (nPts >= 4) {
    store<f32>(ptrBuf + 36, x3); store<f32>(ptrBuf + 40, y3); store<f32>(ptrBuf + 44, z3);
  }
  return ptrBuf;
}

function buildModelMatrix(
  outMat: usize,
  px: f32, py: f32, pz: f32,
  rx: f32, ry: f32, rz: f32,
  sx: f32, sy: f32, sz: f32
): void {
  mat4Scale(gTmpS, sx, sy, sz);
  mat4RotateX(gTmpRx, rx);
  mat4RotateY(gTmpRy, ry);
  mat4RotateZ(gTmpRz, rz);
  mat4Translate(gTmpT, px, py, pz);
  mat4Mul(gTmpMatA, gTmpRx, gTmpS);
  mat4Mul(gTmpMatB, gTmpRy, gTmpMatA);
  mat4Mul(gTmpMatA, gTmpRz, gTmpMatB);
  mat4Mul(outMat, gTmpT, gTmpMatA);
}

function writePbrUniformSlot(
  uBase: usize,
  mvpPtr: usize,
  modelPtr: usize,
  camX: f32,
  camY: f32,
  camZ: f32,
  objX: f32,
  objY: f32,
  objZ: f32,
  metallic: f32,
  roughness: f32,
  xrayFactor: f32,
  flags: f32,
  entityId: i32
): void {
  mat4Copy(uBase, mvpPtr);
  mat4Copy(uBase + 64, modelPtr);
  mat4Copy(uBase + 128, gLightVpMat);

  // 48..51: view vector (camPos - objPos) & timeSec
  store<f32>(uBase + 192, camX - objX);
  store<f32>(uBase + 196, camY - objY);
  store<f32>(uBase + 200, camZ - objZ);
  store<f32>(uBase + 204, gTimeSec);

  // 52..55: lightDir [0.5, 0.8, 0.3], ambient = 0.25
  store<f32>(uBase + 208, 0.5 as f32);
  store<f32>(uBase + 212, 0.8 as f32);
  store<f32>(uBase + 216, 0.3 as f32);
  store<f32>(uBase + 220, 0.25 as f32);

  // 56..59: metallic, roughness, xrayFactor, flags
  store<f32>(uBase + 224, metallic);
  store<f32>(uBase + 228, roughness);
  store<f32>(uBase + 232, xrayFactor);
  store<f32>(uBase + 236, flags);

  // 60..63: entityId + padding
  let zero: f32 = 0.0 as f32;
  store<f32>(uBase + 240, entityId as f32);
  store<f32>(uBase + 244, zero);
  store<f32>(uBase + 248, zero);
  store<f32>(uBase + 252, zero);
}

function drawMeshPbr(
  meshPtr: usize,
  px: f32, py: f32, pz: f32,
  rx: f32, ry: f32, rz: f32,
  sx: f32, sy: f32, sz: f32,
  camX: f32, camY: f32, camZ: f32,
  metallic: f32,
  roughness: f32,
  xrayFactor: f32,
  entityId: i32
): void {
  if (meshPtr == 0 || gUboSlot >= MAX_UBO_SLOTS) return;
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  buildModelMatrix(gModelMat, px, py, pz, rx, ry, rz, sx, sy, sz);
  mat4Mul(gMvpMat, gViewProjMat, gModelMat);

  let uboOff: i32 = gUboSlot * GFX_UBO_PBR_STRIDE;
  let uBase: usize = gUboBase + (uboOff as usize);
  let effXray: f32 = xrayFactor;
  if (gXrayMode != 0 && effXray < (0.5 as f32)) {
    effXray = 0.85 as f32;
  }
  let flags: f32 = gXrayMode != 0 ? (1.0 as f32) : (0.0 as f32);
  writePbrUniformSlot(
    uBase,
    gMvpMat,
    gModelMat,
    camX,
    camY,
    camZ,
    px,
    py,
    pz,
    metallic,
    roughness,
    effXray,
    flags,
    entityId
  );

  gfxCmdSetUniform(gEncPtr, gUboId, uboOff, GFX_UBO_PBR_STRIDE);
  gfxCmdSetVertexBuffer(gEncPtr, mesh.vbufId, 0);
  if (mesh.ibufId != 0 && mesh.indexCount > 0) {
    gfxCmdSetIndexBuffer(gEncPtr, mesh.ibufId, 0);
    gfxCmdDrawIndexed(gEncPtr, mesh.indexCount, 0, 0);
  } else {
    gfxCmdDraw(gEncPtr, mesh.vertexCount, 0);
  }
  gUboSlot += 1;
}

function setCtrlLookDir(ctrl: WalkController, dx: f32, dy: f32, dz: f32): void {
  let len: f32 = sqrtF32(dx * dx + dy * dy + dz * dz);
  if (len <= (1.0e-6 as f32)) return;
  let inv: f64 = 1.0 / (len as f64);
  let fx: f64 = (dx as f64) * inv;
  let fy: f64 = clampF64((dy as f64) * inv, -1.0, 1.0);
  let fz: f64 = (dz as f64) * inv;
  let rad2deg: f64 = 180.0 / MATH_PI;
  let pitchDeg: f32 = (asinF64(fy) * rad2deg) as f32;
  let yawDeg: f32 = (atan2F64(fx, -fz) * rad2deg) as f32;
  ctrl.yaw = yawDeg;
  ctrl.pitch = clampF32(pitchDeg, -85.0 as f32, 85.0 as f32);
}

function ensureMeshCaches(): void {
  if (gEntityMeshesPtr == 0) {
    gEntityMeshesPtr = stdAlloc(MAX_ENTITIES * 8);
  }
  if (gEntityWaterMeshesPtr == 0) {
    gEntityWaterMeshesPtr = stdAlloc(MAX_ENTITIES * 8);
  }
  if (gRouteMeshesPtr == 0) {
    gRouteMeshesPtr = stdAlloc(MAX_ROUTES * 8);
  }
}

function clearMeshCaches(): void {
  ensureMeshCaches();
  for (let i: i32 = 0; i < MAX_ENTITIES; i += 1) {
    store<usize>(gEntityMeshesPtr + ((i * 8) as usize), 0);
    store<usize>(gEntityWaterMeshesPtr + ((i * 8) as usize), 0);
  }
  for (let i: i32 = 0; i < MAX_ROUTES; i += 1) {
    store<usize>(gRouteMeshesPtr + ((i * 8) as usize), 0);
  }
}

function setEntityMesh(entityId: i32, meshPtr: usize): void {
  if (gEntityMeshesPtr == 0 || entityId <= 0 || entityId > MAX_ENTITIES) return;
  store<usize>(gEntityMeshesPtr + (((entityId - 1) * 8) as usize), meshPtr);
}

function getEntityMesh(entityId: i32): usize {
  if (gEntityMeshesPtr == 0 || entityId <= 0 || entityId > MAX_ENTITIES) return 0;
  return load<usize>(gEntityMeshesPtr + (((entityId - 1) * 8) as usize));
}

function setEntityWaterMesh(entityId: i32, meshPtr: usize): void {
  if (gEntityWaterMeshesPtr == 0 || entityId <= 0 || entityId > MAX_ENTITIES) return;
  store<usize>(gEntityWaterMeshesPtr + (((entityId - 1) * 8) as usize), meshPtr);
}

function getEntityWaterMesh(entityId: i32): usize {
  if (gEntityWaterMeshesPtr == 0 || entityId <= 0 || entityId > MAX_ENTITIES) return 0;
  return load<usize>(gEntityWaterMeshesPtr + (((entityId - 1) * 8) as usize));
}

function setRouteMesh(routeId: i32, meshPtr: usize): void {
  if (gRouteMeshesPtr == 0 || routeId <= 0 || routeId > MAX_ROUTES) return;
  store<usize>(gRouteMeshesPtr + (((routeId - 1) * 8) as usize), meshPtr);
}

function getRouteMesh(routeId: i32): usize {
  if (gRouteMeshesPtr == 0 || routeId <= 0 || routeId > MAX_ROUTES) return 0;
  return load<usize>(gRouteMeshesPtr + (((routeId - 1) * 8) as usize));
}

function bindBasePipelineAndShader(): void {
  if (gXrayMode != 0) {
    gfxCmdSetPipeline(gEncPtr, gPipeXrayId);
    if (gShaderXrayId > 0) {
      gfxCmdSetShader(gEncPtr, gShaderXrayId);
    }
  } else {
    gfxCmdSetPipeline(gEncPtr, gPipeSolidId);
    if (gShaderPbrId > 0) {
      gfxCmdSetShader(gEncPtr, gShaderPbrId);
    }
  }
}

function renderFlowParticles(camX: f32, camY: f32, camZ: f32): void {
  if (gParticleBeadMesh == 0 || gScPtr == 0) return;
  let sc: SceneIr = changetype<SceneIr>(gScPtr);
  if (sc.routeCount <= 0) return;

  let switchedShader: bool = false;
  if (gShaderParticlesId > 0) {
    gfxCmdSetPipeline(gEncPtr, gPipeXrayId);
    gfxCmdSetShader(gEncPtr, gShaderParticlesId);
    switchedShader = true;
  }

  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  for (let r: i32 = 1; r <= sc.routeCount; r += 1) {
    let rPtr: usize = sceneIrGetRoute(gScPtr, r);
    if (rPtr == 0) continue;
    let rt: SceneRoute = changetype<SceneRoute>(rPtr);
    let nPts: i32 = rt.pts3dCount;
    if (rt.pts3dPtr == 0 || nPts < 2) continue;
    let spd: f32 = absF32(rt.flowSpeed);
    if (spd <= (0.001 as f32)) continue;

    let nSegs: i32 = nPts - 1;
    for (let b: i32 = 0; b < 3; b += 1) {
      let phase: f32 = gTimeSec * spd * (0.25 as f32) + (b as f32) * (0.3333 as f32);
      let t: f32 = phase - ((phase as i32) as f32);
      if (t < zero) t = t + one;
      let segF: f32 = t * (nSegs as f32);
      let segIdx: i32 = segF as i32;
      if (segIdx >= nSegs) segIdx = nSegs - 1;
      if (segIdx < 0) segIdx = 0;
      let localT: f32 = segF - (segIdx as f32);

      let p0: usize = rt.pts3dPtr + ((segIdx * 12) as usize);
      let p1: usize = rt.pts3dPtr + (((segIdx + 1) * 12) as usize);
      let x0: f32 = load<f32>(p0);
      let y0: f32 = load<f32>(p0 + 4);
      let z0: f32 = load<f32>(p0 + 8);
      let x1: f32 = load<f32>(p1);
      let y1: f32 = load<f32>(p1 + 4);
      let z1: f32 = load<f32>(p1 + 8);

      let bx: f32 = x0 + (x1 - x0) * localT;
      let by: f32 = y0 + (y1 - y0) * localT;
      let bz: f32 = z0 + (z1 - z0) * localT;

      drawMeshPbr(
        gParticleBeadMesh,
        bx, by, bz,
        zero, gTimeSec * (2.0 as f32), zero,
        one, one, one,
        camX, camY, camZ,
        0.10 as f32, 0.10 as f32, 0.90 as f32, 0
      );
    }
  }

  if (switchedShader) {
    bindBasePipelineAndShader();
  }
}

function renderScene3dForEye(camX: f32, camY: f32, camZ: f32, eyeXrayScale: f32): void {
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  if (gScPtr == 0) return;

  let sc: SceneIr = changetype<SceneIr>(gScPtr);
  let flowSpd: f32 = 0.0 as f32;
  let rtRefId: i32 = gPrimaryRouteId > 0 ? gPrimaryRouteId : (sc.routeCount > 0 ? 1 : 0);
  if (rtRefId > 0) {
    let rtPtr: usize = sceneIrGetRoute(gScPtr, rtRefId);
    if (rtPtr != 0) {
      let rt0: SceneRoute = changetype<SceneRoute>(rtPtr);
      flowSpd = absF32(rt0.flowSpeed);
    }
  }

  bindBasePipelineAndShader();

  // Concrete pad
  drawMeshPbr(
    gPadMesh,
    1.0 as f32, -0.125 as f32, 0.8 as f32,
    zero, zero, zero,
    one, one, one,
    camX, camY, camZ,
    0.10 as f32, 0.78 as f32, eyeXrayScale * (0.45 as f32), 0
  );

  // Access Stairs & Handrail
  drawMeshPbr(
    gStairsMesh,
    6.4 as f32, zero, -3.2 as f32,
    zero, zero, zero,
    one, one, one,
    camX, camY, camZ,
    0.60 as f32, 0.42 as f32, eyeXrayScale * (0.80 as f32), 0
  );

  // Render all SceneEntities + water surfaces for BasinOpen / TankRibbed
  for (let i: i32 = 1; i <= sc.entityCount; i += 1) {
    let ePtr: usize = sceneIrGetEntity(gScPtr, i);
    if (ePtr == 0) continue;
    let ent: SceneEntity = changetype<SceneEntity>(ePtr);
    let meshPtr: usize = getEntityMesh(i);
    if (meshPtr == 0) continue;

    let metallic: f32 = 0.65 as f32;
    let roughness: f32 = 0.35 as f32;
    if (ent.matId > 0) {
      let mPtr: usize = sceneIrGetMaterial(gScPtr, ent.matId);
      if (mPtr != 0) {
        let mat: SceneMaterial = changetype<SceneMaterial>(mPtr);
        metallic = mat.metallic;
        roughness = mat.roughness;
      }
    }

    let isBasin: bool = ent.geomKind == (GeomKind.BasinOpen as i32);
    let isTank: bool = ent.geomKind == (GeomKind.TankRibbed as i32);
    let bodyScaleY: f32 = ent.d3ScaleY;
    let bodyXray: f32 = eyeXrayScale;
    if (isBasin) {
      bodyScaleY = one;
      bodyXray = eyeXrayScale * (0.75 as f32);
    } else if (isTank) {
      bodyScaleY = clampF32(ent.d3ScaleY, 0.45 as f32, 1.50 as f32);
    }

    drawMeshPbr(
      meshPtr,
      ent.d3PosX, ent.d3PosY, ent.d3PosZ,
      ent.d3RotX, ent.d3RotY, ent.d3RotZ,
      ent.d3ScaleX, bodyScaleY, ent.d3ScaleZ,
      camX, camY, camZ,
      metallic, roughness, bodyXray, i
    );

    let waterMeshPtr: usize = getEntityWaterMesh(i);
    if (waterMeshPtr != 0) {
      let waterScaleY: f32 = clampF32(ent.d3ScaleY, 0.25 as f32, 1.35 as f32);
      let waterPosY: f32 = isBasin
        ? ent.d3PosY + (0.52 as f32) * waterScaleY
        : ent.d3PosY + (1.15 as f32) * waterScaleY;
      let switchedWater: bool = false;
      if (gXrayMode == 0 && gShaderWaterId > 0) {
        gfxCmdSetPipeline(gEncPtr, gPipeXrayId);
        gfxCmdSetShader(gEncPtr, gShaderWaterId);
        switchedWater = true;
      }
      drawMeshPbr(
        waterMeshPtr,
        ent.d3PosX, waterPosY, ent.d3PosZ,
        zero, zero, zero,
        ent.d3ScaleX, waterScaleY, ent.d3ScaleZ,
        camX, camY, camZ,
        0.15 as f32, 0.18 as f32, flowSpd > (0.1 as f32) ? (0.65 as f32) : (0.30 as f32), i
      );
      if (switchedWater) {
        bindBasePipelineAndShader();
      }
    }
  }

  // Render all SceneRoutes (3D Process Pipes)
  let pipeXray: f32 = gXrayMode != 0 ? clampF32((0.45 as f32) + flowSpd * (0.35 as f32), 0.35 as f32, 1.0 as f32) : (0.0 as f32);
  for (let r: i32 = 1; r <= sc.routeCount; r += 1) {
    let pipeMesh: usize = getRouteMesh(r);
    if (pipeMesh == 0) continue;
    drawMeshPbr(
      pipeMesh,
      zero, zero, zero,
      zero, zero, zero,
      one, one, one,
      camX, camY, camZ,
      0.55 as f32, 0.35 as f32, pipeXray, 0
    );
  }

  // Animated glowing flow particle beads along SceneRoutes
  renderFlowParticles(camX, camY, camZ);
}

function renderPidOverlayPass(): void {
  if (gPidVisible == 0 || gGfx2dPtr == 0 || gPidViewPtr == 0) return;
  let g2d: Gfx2d = changetype<Gfx2d>(gGfx2dPtr);
  g2d.vtxCount = 0;
  g2d.lineVtxCount = 0;
  g2d.texVtxCount = 0;
  g2d.texCallCount = 0;

  let w: f32 = gWidth as f32;
  let h: f32 = gHeight as f32;
  let pipW: f32 = w * (0.42 as f32);
  let pipH: f32 = h * (0.42 as f32);
  let pipX: f32 = w - pipW - (8.0 as f32);
  let pipY: f32 = h - pipH - (8.0 as f32);

  gfx2dFillRect(gGfx2dPtr, pipX, pipY, pipW, pipH, 0.05 as f32, 0.09 as f32, 0.16 as f32, 0.88 as f32);
  let view: PidView2d = changetype<PidView2d>(gPidViewPtr);
  let oldPanX: f32 = view.panX;
  let oldPanY: f32 = view.panY;
  let oldZoom: f32 = view.zoom;
  view.zoom = pipW / (1000.0 as f32);
  view.panX = 0.0 as f32;
  view.panY = 0.0 as f32;
  pid2dRenderSheet(gGfx2dPtr, gScPtr, gPidViewPtr, pipX, pipY, pipW, pipH);
  gfx2dDrawText(gGfx2dPtr, "PID" as usize, 3, pipX + (6.0 as f32), pipY + (6.0 as f32), 1.0 as f32, 0.85 as f32, 0.92 as f32, 1.0 as f32, 1.0 as f32);
  view.panX = oldPanX;
  view.panY = oldPanY;
  view.zoom = oldZoom;

  let uBase: usize = gfxBufferDataPtr(gDevPtr, gPidUboId);
  if (uBase != 0) {
    mat4Ortho(uBase, 0.0 as f32, w, h, 0.0 as f32, -1.0 as f32, 1.0 as f32);
    mat4Identity(uBase + 64);
    mat4Identity(uBase + 128);
    store<f32>(uBase + 192, 0.0 as f32);
    store<f32>(uBase + 196, 0.0 as f32);
    store<f32>(uBase + 200, 1.0 as f32);
    store<f32>(uBase + 204, gTimeSec);
    store<f32>(uBase + 208, 0.0 as f32);
    store<f32>(uBase + 212, 0.0 as f32);
    store<f32>(uBase + 216, 1.0 as f32);
    store<f32>(uBase + 220, 1.0 as f32);
    store<f32>(uBase + 224, 0.0 as f32);
    store<f32>(uBase + 228, 0.9 as f32);
    store<f32>(uBase + 232, 0.85 as f32);
    store<f32>(uBase + 236, 0.0 as f32);
    store<f32>(uBase + 240, 0.0 as f32);
  }

  gfxCmdSetViewport(gEncPtr, 0, 0, gWidth, gHeight);
  gfxCmdSetTexture(gEncPtr, 0);
  if (g2d.vtxCount > 0) {
    gfxCmdSetPipeline(gEncPtr, gPipe2dTriId);
    gfxCmdSetUniform(gEncPtr, gPidUboId, 0, GFX_UBO_PBR_STRIDE);
    gfxCmdSetVertexBuffer(gEncPtr, g2d.vbufId, 0);
    gfxCmdDraw(gEncPtr, g2d.vtxCount, 0);
  }
  if (g2d.lineVtxCount > 0) {
    gfxCmdSetPipeline(gEncPtr, gPipe2dLineId);
    gfxCmdSetUniform(gEncPtr, gPidUboId, 0, GFX_UBO_PBR_STRIDE);
    gfxCmdSetVertexBuffer(gEncPtr, g2d.lineVbufId, 0);
    gfxCmdDraw(gEncPtr, g2d.lineVtxCount, 0);
  }
}

export fn plantInit(width: i32, height: i32): i32 {
  stdArenaInit(256);

  gWidth = width > 0 ? width : 320;
  gHeight = height > 0 ? height : 240;

  gDevPtr = gfxCreateDevice(GFX_BACKEND_VULKAN, gWidth, gHeight);
  if (gDevPtr == 0) return -1;
  gEncPtr = gfxCreateEncoder(512);
  if (gEncPtr == 0) return -2;

  gPipeSolidId = gfxCreatePipeline(gDevPtr, GFX_TOPO_TRIANGLES, GFX_BLEND_NONE, GFX_CULL_BACK, 1);
  gPipeXrayId = gfxCreatePipeline(gDevPtr, GFX_TOPO_TRIANGLES, GFX_BLEND_ALPHA, GFX_CULL_NONE, 1);
  gPipe2dTriId = gfxCreatePipeline(gDevPtr, GFX_TOPO_TRIANGLES, GFX_BLEND_ALPHA, GFX_CULL_NONE, 0);
  gPipe2dLineId = gfxCreatePipeline(gDevPtr, GFX_TOPO_LINES, GFX_BLEND_ALPHA, GFX_CULL_NONE, 0);

  gUboId = gfxCreateBuffer(gDevPtr, GFX_BUF_UNIFORM, MAX_UBO_SLOTS * GFX_UBO_PBR_STRIDE);
  gUboBase = gfxBufferDataPtr(gDevPtr, gUboId);
  gPidUboId = gfxCreateBuffer(gDevPtr, GFX_BUF_UNIFORM, GFX_UBO_PBR_STRIDE);

  gSkyTexId = hdrGenerateSkyTexture(gDevPtr, 64, 32);
  gGfx2dPtr = gfx2dCreate(gDevPtr, 2048);

  // Build SceneIr matching examples/water-plant/plant.ms
  gScPtr = sceneIrCreate();
  if (gScPtr == 0) return -3;

  // Entity 1: IntakePump (PMP-080101) on sheet 201
  gIntakePumpId = sceneIrAddEntity(gScPtr, "PMP-080101" as usize, 10, 201, 0);
  let e1: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gIntakePumpId));
  e1.d2X = 140.0 as f32; e1.d2Y = 320.0 as f32; e1.d2W = 64.0 as f32; e1.d2H = 64.0 as f32;
  e1.d2Flags = D2_FLAG_JUMP_3D;
  e1.iconKind = IconKind.CentrifugalPump as i32;
  e1.geomKind = GeomKind.PumpFlanged as i32;
  e1.d3PosX = -7.5 as f32; e1.d3PosY = 0.0 as f32; e1.d3PosZ = 2.5 as f32;
  e1.d3ScaleX = 1.1 as f32; e1.d3ScaleY = 1.1 as f32; e1.d3ScaleZ = 1.1 as f32;
  e1.camStopId = sceneIrAddCameraStop(
    gScPtr,
    -10.0 as f32, 2.2 as f32, 6.2 as f32,
    -7.5 as f32, 0.6 as f32, 2.5 as f32,
    55.0 as f32
  );

  // Entity 2: AerationBasin (TNK-050100) on sheet 201
  gBasinId = sceneIrAddEntity(gScPtr, "TNK-050100" as usize, 10, 201, 0);
  let e2: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gBasinId));
  e2.d2X = 420.0 as f32; e2.d2Y = 280.0 as f32; e2.d2W = 140.0 as f32; e2.d2H = 110.0 as f32;
  e2.d2Flags = D2_FLAG_JUMP_3D;
  e2.iconKind = IconKind.TankOpen as i32;
  e2.geomKind = GeomKind.BasinOpen as i32;
  e2.d3PosX = -2.0 as f32; e2.d3PosY = 0.0 as f32; e2.d3PosZ = 2.5 as f32;
  e2.camStopId = sceneIrAddCameraStop(
    gScPtr,
    -2.0 as f32, 4.2 as f32, 8.5 as f32,
    -2.0 as f32, 0.8 as f32, 2.5 as f32,
    58.0 as f32
  );

  // Entity 3: PermeatePump (PMP-160101) on sheet 204
  gPermeatePumpId = sceneIrAddEntity(gScPtr, "PMP-160101" as usize, 10, 204, 0);
  let e3: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gPermeatePumpId));
  e3.d2X = 180.0 as f32; e3.d2Y = 340.0 as f32; e3.d2W = 64.0 as f32; e3.d2H = 64.0 as f32;
  e3.d2Flags = D2_FLAG_JUMP_3D;
  e3.iconKind = IconKind.CentrifugalPump as i32;
  e3.geomKind = GeomKind.PumpFlanged as i32;
  e3.d3PosX = 3.2 as f32; e3.d3PosY = 0.0 as f32; e3.d3PosZ = 2.5 as f32;
  e3.d3ScaleX = 1.1 as f32; e3.d3ScaleY = 1.1 as f32; e3.d3ScaleZ = 1.1 as f32;
  e3.camStopId = sceneIrAddCameraStop(
    gScPtr,
    1.2 as f32, 2.0 as f32, 6.2 as f32,
    3.2 as f32, 0.6 as f32, 2.5 as f32,
    55.0 as f32
  );

  // Entity 4: ControlValve (VLV-160102) on sheet 204
  gValveId = sceneIrAddEntity(gScPtr, "VLV-160102" as usize, 10, 204, 0);
  let e4: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gValveId));
  e4.d2X = 440.0 as f32; e4.d2Y = 344.0 as f32; e4.d2W = 56.0 as f32; e4.d2H = 56.0 as f32;
  e4.d2Flags = D2_FLAG_JUMP_3D;
  e4.iconKind = IconKind.GateValve as i32;
  e4.geomKind = GeomKind.HandwheelValve as i32;
  e4.d3PosX = 6.0 as f32; e4.d3PosY = 0.9 as f32; e4.d3PosZ = 1.5 as f32;
  e4.vrGrab = VrGrab.HingeY as i32;
  e4.vrMin = 0.0 as f32;
  e4.vrMax = 1.0 as f32;
  e4.camStopId = sceneIrAddCameraStop(
    gScPtr,
    6.8 as f32, 2.1 as f32, 4.6 as f32,
    6.0 as f32, 0.9 as f32, 1.5 as f32,
    52.0 as f32
  );

  // Entity 5: PermeateTank (TNK-160100) on sheet 204
  gTankId = sceneIrAddEntity(gScPtr, "TNK-160100" as usize, 10, 204, 0);
  let e5: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gTankId));
  e5.d2X = 740.0 as f32; e5.d2Y = 290.0 as f32; e5.d2W = 120.0 as f32; e5.d2H = 130.0 as f32;
  e5.d2Flags = D2_FLAG_JUMP_3D;
  e5.iconKind = IconKind.TankClosed as i32;
  e5.geomKind = GeomKind.TankRibbed as i32;
  e5.d3PosX = 9.5 as f32; e5.d3PosY = 0.0 as f32; e5.d3PosZ = -1.5 as f32;
  e5.camStopId = sceneIrAddCameraStop(
    gScPtr,
    12.5 as f32, 3.8 as f32, 4.5 as f32,
    9.5 as f32, 1.8 as f32, -1.5 as f32,
    55.0 as f32
  );

  // Process Pipe Routes
  let r0Id: i32 = sceneIrAddRoute(gScPtr, gIntakePumpId, gBasinId, 201, Router.Orthogonal as i32, Crossing.None as i32, 0.32 as f32, 1.5 as f32);
  let r1Id: i32 = sceneIrAddRoute(gScPtr, gBasinId, gPermeatePumpId, 201, Router.Orthogonal as i32, Crossing.None as i32, 0.30 as f32, 1.5 as f32);
  let r2Id: i32 = sceneIrAddRoute(gScPtr, gPermeatePumpId, gValveId, 204, Router.Orthogonal as i32, Crossing.None as i32, 0.28 as f32, 1.5 as f32);
  let r3Id: i32 = sceneIrAddRoute(gScPtr, gValveId, gTankId, 204, Router.Orthogonal as i32, Crossing.None as i32, 0.28 as f32, 1.5 as f32);
  gPrimaryRouteId = r3Id;

  let pts0: usize = allocPipePts3d(
    4,
    -6.7 as f32, 0.65 as f32, 2.5 as f32,
    -4.8 as f32, 0.65 as f32, 2.5 as f32,
    -4.8 as f32, 1.25 as f32, 2.5 as f32,
    -4.1 as f32, 1.25 as f32, 2.5 as f32
  );
  let pts1: usize = allocPipePts3d(
    2,
    0.1 as f32, 0.55 as f32, 2.5 as f32,
    2.4 as f32, 0.55 as f32, 2.5 as f32,
    0.0 as f32, 0.0 as f32, 0.0 as f32,
    0.0 as f32, 0.0 as f32, 0.0 as f32
  );
  let pts2: usize = allocPipePts3d(
    4,
    3.6 as f32, 1.1 as f32, 2.5 as f32,
    4.6 as f32, 1.1 as f32, 2.5 as f32,
    4.6 as f32, 0.9 as f32, 1.5 as f32,
    5.35 as f32, 0.9 as f32, 1.5 as f32
  );
  let pts3: usize = allocPipePts3d(
    4,
    6.65 as f32, 0.9 as f32, 1.5 as f32,
    7.4 as f32, 0.9 as f32, 1.5 as f32,
    7.4 as f32, 0.9 as f32, -1.5 as f32,
    7.8 as f32, 0.9 as f32, -1.5 as f32
  );

  let rt0: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(gScPtr, r0Id));
  rt0.pts3dPtr = pts0; rt0.pts3dCount = 4;
  let rt1: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(gScPtr, r1Id));
  rt1.pts3dPtr = pts1; rt1.pts3dCount = 2;
  let rt2: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(gScPtr, r2Id));
  rt2.pts3dPtr = pts2; rt2.pts3dCount = 4;
  let rt3: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(gScPtr, r3Id));
  rt3.pts3dPtr = pts3; rt3.pts3dCount = 4;

  // Build procedural 3D meshes
  gPadMesh = createBoxMesh(gDevPtr, 23.0 as f32, 0.25 as f32, 11.0 as f32, 0.28 as f32, 0.33 as f32, 0.40 as f32, 1.0 as f32);
  gIntakePumpMesh = geomCreateFlangedPump(gDevPtr, 1.25 as f32, 0.20 as f32, 0.50 as f32, 0.92 as f32);
  gBasinMesh = geomCreateOpenBasin(gDevPtr, 4.6 as f32, 3.2 as f32, 1.6 as f32, 0.22 as f32, 0.52 as f32, 0.58 as f32, 0.64 as f32);
  gBasinWaterMesh = createBoxMesh(gDevPtr, 4.1 as f32, 0.95 as f32, 2.7 as f32, 0.10 as f32, 0.58 as f32, 0.85 as f32, 0.90 as f32);
  gPermeatePumpMesh = geomCreateFlangedPump(gDevPtr, 1.25 as f32, 0.08 as f32, 0.65 as f32, 0.88 as f32);
  gValveOpening = 0.85 as f32;
  gBuiltValveOpening = gValveOpening;
  gValveMesh = geomCreateHandwheelValve(gDevPtr, 1.35 as f32, gValveOpening * (360.0 as f32), 0.16 as f32, 0.76 as f32, 0.38 as f32);
  gTankMesh = geomCreateRibbedTank(gDevPtr, 1.85 as f32, 3.8 as f32, 24, 0.74 as f32, 0.80 as f32, 0.86 as f32);
  gStairsMesh = geomCreateStairsAndHandrail(gDevPtr, 1.1 as f32, 2.6 as f32, 10, 0.64 as f32, 0.68 as f32, 0.72 as f32);

  gPipe0Mesh = geomCreatePipePolyline(gDevPtr, pts0, 4, 0.16 as f32, 12, 0.24 as f32, 0.65 as f32, 0.92 as f32);
  gPipe1Mesh = geomCreatePipePolyline(gDevPtr, pts1, 2, 0.15 as f32, 12, 0.20 as f32, 0.72 as f32, 0.92 as f32);
  gPipe2Mesh = geomCreatePipePolyline(gDevPtr, pts2, 4, 0.14 as f32, 12, 0.18 as f32, 0.80 as f32, 0.94 as f32);
  gPipe3Mesh = geomCreatePipePolyline(gDevPtr, pts3, 4, 0.14 as f32, 12, 0.18 as f32, 0.80 as f32, 0.94 as f32);
  gParticleBeadMesh = createBoxMesh(gDevPtr, 0.18 as f32, 0.18 as f32, 0.18 as f32, 0.25 as f32, 0.92 as f32, 1.0 as f32, 0.95 as f32);

  clearMeshCaches();
  setEntityMesh(gIntakePumpId, gIntakePumpMesh);
  setEntityMesh(gBasinId, gBasinMesh);
  setEntityWaterMesh(gBasinId, gBasinWaterMesh);
  setEntityMesh(gPermeatePumpId, gPermeatePumpMesh);
  setEntityMesh(gValveId, gValveMesh);
  setEntityMesh(gTankId, gTankMesh);

  let m1: i32 = sceneIrAddMaterial(gScPtr, packRgba8Bytes(51, 128, 235, 255), 0.75 as f32, 0.32 as f32, 0);
  let m2: i32 = sceneIrAddMaterial(gScPtr, packRgba8Bytes(133, 148, 163, 255), 0.15 as f32, 0.65 as f32, 0);
  let m3: i32 = sceneIrAddMaterial(gScPtr, packRgba8Bytes(20, 166, 224, 255), 0.80 as f32, 0.28 as f32, 0);
  let m4: i32 = sceneIrAddMaterial(gScPtr, packRgba8Bytes(41, 194, 97, 255), 0.70 as f32, 0.35 as f32, 0);
  let m5: i32 = sceneIrAddMaterial(gScPtr, packRgba8Bytes(189, 204, 219, 255), 0.82 as f32, 0.30 as f32, 0);
  let e1Mat: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gIntakePumpId));
  e1Mat.matId = m1;
  let e2Mat: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gBasinId));
  e2Mat.matId = m2;
  let e3Mat: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gPermeatePumpId));
  e3Mat.matId = m3;
  let e4Mat: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gValveId));
  e4Mat.matId = m4;
  let e5Mat: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(gScPtr, gTankId));
  e5Mat.matId = m5;

  setRouteMesh(r0Id, gPipe0Mesh);
  setRouteMesh(r1Id, gPipe1Mesh);
  setRouteMesh(r2Id, gPipe2Mesh);
  setRouteMesh(r3Id, gPipe3Mesh);
  gDefaultSceneActive = 1;

  // Initialize WaterNetworkSolver (5 nodes, 4 pipes)
  let pool: ptr<ScratchPool> = scratchPoolNew(65536);
  gPoolPtr = pool as usize;
  let solver: ptr<WaterNetworkSolver> = waterNetworkSolverNew(pool, 5, 4, HeadLossFormula.HazenWilliams);
  gSolverPtr = solver as usize;
  solver.setNode(0 as PipeNodeId, PipeNodeKind.Reservoir, 0.0, 0.0, 38.0);
  solver.setNode(1 as PipeNodeId, PipeNodeKind.Junction, 1.0, 0.0, 0.0);
  solver.setNode(2 as PipeNodeId, PipeNodeKind.Junction, 1.0, 0.0, 0.0);
  solver.setNode(3 as PipeNodeId, PipeNodeKind.Junction, 1.0, 0.0, 0.0);
  solver.setNode(4 as PipeNodeId, PipeNodeKind.Reservoir, 0.0, 0.0, 6.0);
  solver.setPipe(0 as PipeId, 0 as PipeNodeId, 1 as PipeNodeId, 12.0, 0.32, 130.0, 45.0);
  solver.setPipe(1 as PipeId, 1 as PipeNodeId, 2 as PipeNodeId, 10.0, 0.30, 130.0, 45.0);
  solver.setPipe(2 as PipeId, 2 as PipeNodeId, 3 as PipeNodeId, 8.0, 0.28, 130.0, 45.0);
  solver.setPipe(3 as PipeId, 3 as PipeNodeId, 4 as PipeNodeId, 12.0, 0.28, 130.0, 45.0);

  // Initialize WalkController, PlantSyncState, PidView2d, VrStereoRig
  gCtrlPtr = walkCreate(1.0 as f32, 3.0 as f32, 13.5 as f32);
  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  ctrl.eyeHeight = 3.0 as f32;
  ctrl.floorY = 0.0 as f32;
  ctrl.pitch = -8.0 as f32;

  gSyncPtr = syncCreate();
  gActiveSheet = 204;
  gPidViewPtr = pid2dCreateView(gActiveSheet);
  let eyeW: i32 = gWidth / 2 > 0 ? gWidth / 2 : 1;
  gVrRigPtr = vrCreateStereoRig(0.064 as f32, 78.0 as f32, 0.1 as f32, 200.0 as f32, eyeW, gHeight);

  // Scratch matrices & vectors
  gProjMat = mat4New();
  gViewMat = mat4New();
  gViewProjMat = mat4New();
  gModelMat = mat4New();
  gMvpMat = mat4New();
  gLightVpMat = mat4New();
  mat4Identity(gLightVpMat);
  gTmpMatA = mat4New();
  gTmpMatB = mat4New();
  gTmpT = mat4New();
  gTmpS = mat4New();
  gTmpRx = mat4New();
  gTmpRy = mat4New();
  gTmpRz = mat4New();
  gHeadPosPtr = stdAlloc(12);
  gTmpEyePtr = stdAlloc(12);
  gTmpTgtPtr = stdAlloc(12);
  gLenBoxPtr = stdAlloc(4);

  // Initial hydraulic solve before frame serialization mark
  animUpdateHydraulics(gScPtr, gSolverPtr, gPoolPtr, 2, gValveOpening as f64, 0.0 as f32);

  gSerMark = 0;
  gCmdBufPtr = 0;
  gCmdBufLen = 0;
  gXrayMode = 0;
  gVrMode = 0;
  gPidVisible = 0;
  gTimeSec = 0.0 as f32;
  gInitialized = 1;
  return 0;
}

export fn plantSetValve(opening: f32): void {
  gValveOpening = vrSolveGrabConstraint(
    VrGrab.HingeY as i32,
    0.0 as f32,
    1.0 as f32,
    opening,
    0.0 as f32
  );
  if (gInitialized != 0 && gDefaultSceneActive != 0 && gScPtr != 0 && gSolverPtr != 0 && gPoolPtr != 0) {
    animUpdateHydraulics(gScPtr, gSolverPtr, gPoolPtr, 2, gValveOpening as f64, 0.0 as f32);
  }
}

export fn plantToggleXray(): i32 {
  gXrayMode = gXrayMode == 0 ? 1 : 0;
  return gXrayMode;
}

export fn plantToggleVr(): i32 {
  gVrMode = gVrMode == 0 ? 1 : 0;
  return gVrMode;
}

export fn plantToggleMode(): i32 {
  if (gCtrlPtr == 0) return 0;
  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  ctrl.mode = ctrl.mode == WALK_MODE_WALK ? WALK_MODE_FLY : WALK_MODE_WALK;
  return ctrl.mode;
}

export fn plantTogglePid(): i32 {
  gPidVisible = gPidVisible == 0 ? 1 : 0;
  return gPidVisible;
}

export fn plantStartTour(): void {
  if (gCtrlPtr == 0) return;
  if (gSyncPtr != 0) {
    let st: PlantSyncState = changetype<PlantSyncState>(gSyncPtr);
    st.flightActive = 0;
  }
  walkStartTour(gCtrlPtr, 12.0 as f32);
}

export fn plantSelectEntity(entityId: i32): i32 {
  if (gInitialized == 0 || gSyncPtr == 0 || gScPtr == 0 || gCtrlPtr == 0) return 0;
  if (entityId <= 0) return 0;
  let entPtr: usize = sceneIrGetEntity(gScPtr, entityId);
  if (entPtr == 0) return 0;
  let ent: SceneEntity = changetype<SceneEntity>(entPtr);
  if (ent.sheetId > 0) {
    gActiveSheet = ent.sheetId;
    if (gPidViewPtr != 0) {
      let view: PidView2d = changetype<PidView2d>(gPidViewPtr);
      view.activeSheetId = gActiveSheet;
      view.selectedEntityId = entityId;
    }
  }

  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  ctrl.tourActive = 0;
  let deg2rad: f64 = MATH_PI / 180.0;
  let yawRad: f32 = ((ctrl.yaw as f64) * deg2rad) as f32;
  let pitchRad: f32 = ((ctrl.pitch as f64) * deg2rad) as f32;
  let cp: f32 = cosF32(pitchRad);
  let fx: f32 = sinF32(yawRad) * cp;
  let fy: f32 = sinF32(pitchRad);
  let fz: f32 = -cosF32(yawRad) * cp;

  syncOnClick2dEntity(
    gSyncPtr,
    gScPtr,
    entityId,
    ctrl.posX,
    ctrl.posY,
    ctrl.posZ,
    ctrl.posX + fx,
    ctrl.posY + fy,
    ctrl.posZ + fz
  );
  return entityId;
}

export fn plantClick2d(mx: f32, my: f32): i32 {
  if (gInitialized == 0 || gScPtr == 0 || gPidViewPtr == 0) return 0;
  let hitId: i32 = 0;
  if (mx < (0.0 as f32)) {
    hitId = my >= (1.0 as f32) ? (my as i32) : gValveId;
  } else {
    hitId = pid2dHitTest(gScPtr, gPidViewPtr, mx, my);
  }
  if (hitId <= 0) return 0;
  return plantSelectEntity(hitId);
}

export fn plantTick(dt: f32, keyMask: i32, mouseDx: f32, mouseDy: f32): i32 {
  if (gInitialized == 0) return -1;

  if (gSerMark != 0) {
    stdArenaReset(gSerMark);
    gSerMark = 0;
  }

  let stepDt: f32 = dt > (0.0 as f32) ? dt : (0.016 as f32);
  gTimeSec = gTimeSec + stepDt;

  // Rebuild valve mesh before gSerMark if opening changed
  if (absF32(gValveOpening - gBuiltValveOpening) > (0.005 as f32)) {
    gBuiltValveOpening = gValveOpening;
    gValveMesh = geomCreateHandwheelValve(
      gDevPtr,
      1.35 as f32,
      gValveOpening * (360.0 as f32),
      0.16 as f32,
      0.76 as f32,
      0.38 as f32
    );
    if (gValveId > 0) {
      setEntityMesh(gValveId, gValveMesh);
    }
  }

  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  let st: PlantSyncState = changetype<PlantSyncState>(gSyncPtr);
  let hasInput: bool =
    keyMask != 0 ||
    absF32(mouseDx) > (0.0001 as f32) ||
    absF32(mouseDy) > (0.0001 as f32);

  if (hasInput) {
    st.flightActive = 0;
    ctrl.tourActive = 0;
    walkStep(gCtrlPtr, stepDt, keyMask, mouseDx, mouseDy);
  } else if (st.flightActive != 0) {
    syncStepCameraFlight(gSyncPtr, stepDt, gTmpEyePtr, gTmpTgtPtr);
    let ex: f32 = load<f32>(gTmpEyePtr);
    let ey: f32 = load<f32>(gTmpEyePtr + 4);
    let ez: f32 = load<f32>(gTmpEyePtr + 8);
    let tx: f32 = load<f32>(gTmpTgtPtr);
    let ty: f32 = load<f32>(gTmpTgtPtr + 4);
    let tz: f32 = load<f32>(gTmpTgtPtr + 8);
    ctrl.posX = ex;
    ctrl.posY = ey;
    ctrl.posZ = ez;
    ctrl.floorY = ey - ctrl.eyeHeight;
    ctrl.velY = 0.0 as f32;
    setCtrlLookDir(ctrl, tx - ex, ty - ey, tz - ez);
  } else if (ctrl.tourActive != 0) {
    walkStepTour(gCtrlPtr, gScPtr, stepDt);
    ctrl.floorY = ctrl.posY - ctrl.eyeHeight;
    ctrl.velY = 0.0 as f32;
  } else {
    walkStep(gCtrlPtr, stepDt, 0, 0.0 as f32, 0.0 as f32);
  }

  // Hydraulic update + impeller / valve animation
  let flowSpd: f32 = 1.0 as f32;
  if (gDefaultSceneActive != 0 && gSolverPtr != 0 && gPoolPtr != 0) {
    animUpdateHydraulics(gScPtr, gSolverPtr, gPoolPtr, 2, gValveOpening as f64, stepDt);
  }
  if (gScPtr != 0) {
    let sc: SceneIr = changetype<SceneIr>(gScPtr);
    let rtRefId: i32 = gPrimaryRouteId > 0 ? gPrimaryRouteId : (sc.routeCount > 0 ? 1 : 0);
    if (rtRefId > 0) {
      let rtPtr: usize = sceneIrGetRoute(gScPtr, rtRefId);
      if (rtPtr != 0) {
        let rt0: SceneRoute = changetype<SceneRoute>(rtPtr);
        flowSpd = absF32(rt0.flowSpeed);
      }
    }
    let spinStep: f32 = flowSpd * stepDt * (0.25 as f32);
    for (let i: i32 = 1; i <= sc.entityCount; i += 1) {
      let ePtr: usize = sceneIrGetEntity(gScPtr, i);
      if (ePtr == 0) continue;
      let ent: SceneEntity = changetype<SceneEntity>(ePtr);
      if (ent.geomKind == (GeomKind.PumpFlanged as i32)) {
        ent.d3RotZ = ent.d3RotZ + spinStep;
      }
    }
  }

  // Encode 3D scene pass
  gfxEncoderReset(gEncPtr);
  gUboSlot = 0;

  let clearCol: i32 = gXrayMode != 0
    ? packRgba8Bytes(8, 17, 30, 255)
    : packRgba8Bytes(24, 38, 62, 255);
  gfxCmdBeginPass(gEncPtr, clearCol, 1.0 as f32, 0);
  gfxCmdSetPipeline(gEncPtr, gXrayMode != 0 ? gPipeXrayId : gPipeSolidId);
  gfxCmdSetTexture(gEncPtr, 0);

  if (gVrMode != 0) {
    store<f32>(gHeadPosPtr, ctrl.posX);
    store<f32>(gHeadPosPtr + 4, ctrl.posY);
    store<f32>(gHeadPosPtr + 8, ctrl.posZ);
    for (let eye: i32 = 0; eye < 2; eye += 1) {
      vrApplyViewportForEye(gEncPtr, gVrRigPtr, eye);
      vrComputeEyeMatrices(gVrRigPtr, gHeadPosPtr, ctrl.yaw, ctrl.pitch, eye, gViewProjMat);
      renderScene3dForEye(ctrl.posX, ctrl.posY, ctrl.posZ, gXrayMode != 0 ? (0.85 as f32) : (0.0 as f32));
    }
  } else {
    gfxCmdSetViewport(gEncPtr, 0, 0, gWidth, gHeight);
    let aspect: f32 = (gWidth as f32) / (gHeight > 0 ? (gHeight as f32) : (1.0 as f32));
    let fovRad: f32 = (58.0 * MATH_PI / 180.0) as f32;
    mat4Perspective(gProjMat, fovRad, aspect, 0.1 as f32, 200.0 as f32);
    walkBuildViewMatrix(gCtrlPtr, gViewMat);
    mat4Mul(gViewProjMat, gProjMat, gViewMat);
    renderScene3dForEye(ctrl.posX, ctrl.posY, ctrl.posZ, gXrayMode != 0 ? (0.85 as f32) : (0.0 as f32));
  }

  if (gShaderPbrId > 0 || gShaderWaterId > 0 || gShaderXrayId > 0 || gShaderParticlesId > 0) {
    gfxCmdSetShader(gEncPtr, 0);
  }
  renderPidOverlayPass();
  gfxCmdEndPass(gEncPtr);

  // Mark arena right before serialization so next tick cleanly reclaims previous GFX1 buffer
  gSerMark = stdArenaMark();
  gCmdBufPtr = gfxVulkanSerializeCmdBuf(gDevPtr, gEncPtr, gLenBoxPtr);
  gCmdBufLen = load<i32>(gLenBoxPtr);
  return 0;
}

export fn plantGetCmdBufPtr(): usize {
  return gCmdBufPtr;
}

export fn plantGetCmdBufLen(): i32 {
  return gCmdBufLen;
}

export fn plantGetFlowSpeed(): f32 {
  if (gScPtr == 0 || gPrimaryRouteId <= 0) return 0.0 as f32;
  let rPtr: usize = sceneIrGetRoute(gScPtr, gPrimaryRouteId);
  if (rPtr == 0) return 0.0 as f32;
  let rt: SceneRoute = changetype<SceneRoute>(rPtr);
  return rt.flowSpeed;
}

export fn plantGetSelectedEntity(): i32 {
  if (gSyncPtr == 0) return 0;
  let st: PlantSyncState = changetype<PlantSyncState>(gSyncPtr);
  return st.selectedEntityId;
}

export fn plantGetActiveSheet(): i32 {
  return gActiveSheet;
}

export fn plantGetCamX(): f32 {
  if (gCtrlPtr == 0) return 0.0 as f32;
  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  return ctrl.posX;
}

export fn plantGetCamY(): f32 {
  if (gCtrlPtr == 0) return 0.0 as f32;
  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  return ctrl.posY;
}

export fn plantGetCamZ(): f32 {
  if (gCtrlPtr == 0) return 0.0 as f32;
  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  return ctrl.posZ;
}

export fn plantGetXray(): i32 {
  return gXrayMode;
}

export fn plantGetVr(): i32 {
  return gVrMode;
}

export fn plantGetMode(): i32 {
  if (gCtrlPtr == 0) return 0;
  let ctrl: WalkController = changetype<WalkController>(gCtrlPtr);
  return ctrl.mode;
}

export fn plantWriteFrame(pathPtr: usize, pathLen: i32): i32 {
  if (pathPtr == 0 || pathLen <= 0) return -1;
  if (gCmdBufPtr != 0 && gCmdBufLen > 0) {
    return host_write_file(pathPtr, pathLen, gCmdBufPtr, gCmdBufLen);
  }
  return gfxVulkanWriteCmdBuf(gDevPtr, gEncPtr, pathPtr, pathLen);
}

export fn plantClearScene(): void {
  if (gScPtr != 0) {
    let sc: SceneIr = changetype<SceneIr>(gScPtr);
    sc.entityCount = 0;
    sc.materialCount = 0;
    sc.routeCount = 0;
    sc.camStopCount = 0;
  }
  clearMeshCaches();
  gDefaultSceneActive = 0;
  gIntakePumpId = 0;
  gBasinId = 0;
  gPermeatePumpId = 0;
  gValveId = 0;
  gTankId = 0;
  gPrimaryRouteId = 0;
  if (gSyncPtr != 0) {
    let st: PlantSyncState = changetype<PlantSyncState>(gSyncPtr);
    st.selectedEntityId = 0;
    st.flightActive = 0;
  }
  if (gPidViewPtr != 0) {
    let view: PidView2d = changetype<PidView2d>(gPidViewPtr);
    view.selectedEntityId = 0;
  }
}

function buildProceduralMeshForKind(
  geomKind: i32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): usize {
  if (gDevPtr == 0 || geomKind == (GeomKind.None as i32)) return 0;
  if (geomKind == (GeomKind.PumpFlanged as i32)) {
    return geomCreateFlangedPump(gDevPtr, 1.25 as f32, r, g, b);
  } else if (geomKind == (GeomKind.BasinOpen as i32)) {
    return geomCreateOpenBasin(gDevPtr, 4.6 as f32, 3.2 as f32, 1.6 as f32, 0.22 as f32, r, g, b);
  } else if (geomKind == (GeomKind.HandwheelValve as i32)) {
    return geomCreateHandwheelValve(gDevPtr, 1.35 as f32, gValveOpening * (360.0 as f32), r, g, b);
  } else if (geomKind == (GeomKind.TankRibbed as i32)) {
    return geomCreateRibbedTank(gDevPtr, 1.85 as f32, 3.8 as f32, 24, r, g, b);
  } else if (geomKind == (GeomKind.Cylinder as i32)) {
    return geomCreateCylinder(gDevPtr, 0.65 as f32, 1.8 as f32, 16, r, g, b);
  } else if (geomKind == (GeomKind.PressureGauge as i32)) {
    return geomCreateCylinder(gDevPtr, 0.35 as f32, 0.25 as f32, 16, r, g, b);
  } else if (geomKind == (GeomKind.Stairs as i32)) {
    return geomCreateStairsAndHandrail(gDevPtr, 1.1 as f32, 2.6 as f32, 10, r, g, b);
  }
  return createBoxMesh(gDevPtr, 1.4 as f32, 1.4 as f32, 1.4 as f32, r, g, b, a);
}

export fn plantAddEntity(
  tagPtr: usize,
  tagLen: i32,
  sheetId: i32,
  d2X: f32,
  d2Y: f32,
  d2W: f32,
  d2H: f32,
  d2Flags: i32,
  iconKind: i32,
  d3X: f32,
  d3Y: f32,
  d3Z: f32,
  d3RotX: f32,
  d3RotY: f32,
  d3RotZ: f32,
  d3ScaleX: f32,
  d3ScaleY: f32,
  d3ScaleZ: f32,
  geomKind: i32,
  albedoRgba: i32,
  metallic: f32,
  roughness: f32,
  matFlags: i32,
  vrGrab: i32,
  vrMin: f32,
  vrMax: f32
): i32 {
  if (gInitialized == 0 || gScPtr == 0) return 0;

  let storedTagPtr: usize = 0;
  let storedTagLen: i32 = tagLen > 0 ? tagLen : 0;
  if (tagPtr != 0 && storedTagLen > 0) {
    storedTagPtr = stdAlloc(storedTagLen);
    if (storedTagPtr != 0) {
      for (let i: i32 = 0; i < storedTagLen; i += 1) {
        let off: usize = i as usize;
        store<u8>(storedTagPtr + off, load<u8>(tagPtr + off));
      }
    }
  }

  let eid: i32 = sceneIrAddEntity(gScPtr, storedTagPtr, storedTagLen, sheetId, 0);
  if (eid <= 0) return 0;

  let mid: i32 = sceneIrAddMaterial(gScPtr, albedoRgba, metallic, roughness, matFlags);
  let stopId: i32 = sceneIrAddCameraStop(
    gScPtr,
    d3X + (2.2 as f32), d3Y + (2.4 as f32), d3Z + (4.2 as f32),
    d3X, d3Y + (0.8 as f32), d3Z,
    55.0 as f32
  );

  let entPtr: usize = sceneIrGetEntity(gScPtr, eid);
  if (entPtr == 0) return 0;
  let ent: SceneEntity = changetype<SceneEntity>(entPtr);
  ent.d2X = d2X;
  ent.d2Y = d2Y;
  ent.d2W = d2W > (0.0 as f32) ? d2W : (64.0 as f32);
  ent.d2H = d2H > (0.0 as f32) ? d2H : (64.0 as f32);
  ent.d2Flags = d2Flags;
  ent.iconKind = iconKind;
  ent.d3PosX = d3X;
  ent.d3PosY = d3Y;
  ent.d3PosZ = d3Z;
  ent.d3RotX = d3RotX;
  ent.d3RotY = d3RotY;
  ent.d3RotZ = d3RotZ;
  ent.d3ScaleX = d3ScaleX != (0.0 as f32) ? d3ScaleX : (1.0 as f32);
  ent.d3ScaleY = d3ScaleY != (0.0 as f32) ? d3ScaleY : (1.0 as f32);
  ent.d3ScaleZ = d3ScaleZ != (0.0 as f32) ? d3ScaleZ : (1.0 as f32);
  ent.geomKind = geomKind;
  ent.matId = mid;
  ent.vrGrab = vrGrab;
  ent.vrMin = vrMin;
  ent.vrMax = vrMax;
  ent.camStopId = stopId;

  let r: f32 = 0.75 as f32;
  let g: f32 = 0.78 as f32;
  let b: f32 = 0.82 as f32;
  let a: f32 = 1.0 as f32;
  if (albedoRgba != 0) {
    r = ((albedoRgba & 255) as f32) / (255.0 as f32);
    g = (((albedoRgba >> 8) & 255) as f32) / (255.0 as f32);
    b = (((albedoRgba >> 16) & 255) as f32) / (255.0 as f32);
    a = (((albedoRgba >> 24) & 255) as f32) / (255.0 as f32);
    if (a <= (0.01 as f32)) a = 1.0 as f32;
  }

  let meshPtr: usize = buildProceduralMeshForKind(geomKind, r, g, b, a);
  setEntityMesh(eid, meshPtr);

  if (geomKind == (GeomKind.BasinOpen as i32)) {
    let wMesh: usize = createBoxMesh(
      gDevPtr,
      4.1 as f32, 0.95 as f32, 2.7 as f32,
      0.10 as f32, 0.58 as f32, 0.85 as f32, 0.90 as f32
    );
    setEntityWaterMesh(eid, wMesh);
  } else if (geomKind == (GeomKind.TankRibbed as i32)) {
    let wMesh: usize = geomCreateCylinder(
      gDevPtr,
      1.60 as f32, 2.1 as f32, 20,
      0.10 as f32, 0.58 as f32, 0.85 as f32
    );
    setEntityWaterMesh(eid, wMesh);
  } else if (geomKind == (GeomKind.HandwheelValve as i32) && gValveId == 0) {
    gValveId = eid;
  }

  if (eid == 1 && sheetId > 0) {
    gActiveSheet = sheetId;
    if (gPidViewPtr != 0) {
      let view: PidView2d = changetype<PidView2d>(gPidViewPtr);
      view.activeSheetId = sheetId;
    }
  }
  return eid;
}

export fn plantAddRoute(
  fromId: i32,
  toId: i32,
  sheetId: i32,
  routerKind: i32,
  crossingKind: i32,
  diameter: f32,
  flowSpeed: f32
): i32 {
  if (gInitialized == 0 || gScPtr == 0) return 0;
  let rid: i32 = sceneIrAddRoute(
    gScPtr,
    fromId,
    toId,
    sheetId,
    routerKind,
    crossingKind,
    diameter,
    flowSpeed
  );
  if (rid <= 0) return 0;
  if (gPrimaryRouteId == 0) {
    gPrimaryRouteId = rid;
  }

  let fromPtr: usize = sceneIrGetEntity(gScPtr, fromId);
  let toPtr: usize = sceneIrGetEntity(gScPtr, toId);
  if (fromPtr != 0 && toPtr != 0) {
    let fromEnt: SceneEntity = changetype<SceneEntity>(fromPtr);
    let toEnt: SceneEntity = changetype<SceneEntity>(toPtr);
    let x0: f32 = fromEnt.d3PosX;
    let y0: f32 = fromEnt.d3PosY + (0.8 as f32);
    let z0: f32 = fromEnt.d3PosZ;
    let x1: f32 = toEnt.d3PosX;
    let y1: f32 = toEnt.d3PosY + (0.8 as f32);
    let z1: f32 = toEnt.d3PosZ;
    let midX: f32 = (x0 + x1) * (0.5 as f32);

    let ptsPtr: usize = allocPipePts3d(
      4,
      x0, y0, z0,
      midX, y0, z0,
      midX, y1, z1,
      x1, y1, z1
    );
    let rtPtr: usize = sceneIrGetRoute(gScPtr, rid);
    if (rtPtr != 0) {
      let rt: SceneRoute = changetype<SceneRoute>(rtPtr);
      rt.pts3dPtr = ptsPtr;
      rt.pts3dCount = 4;
    }
    let rad: f32 = clampF32(diameter * (0.5 as f32), 0.06 as f32, 0.35 as f32);
    let pipeMesh: usize = geomCreatePipePolyline(
      gDevPtr,
      ptsPtr,
      4,
      rad,
      12,
      0.20 as f32,
      0.72 as f32,
      0.92 as f32
    );
    setRouteMesh(rid, pipeMesh);
  }
  return rid;
}

export fn plantSetEntityPose3d(
  entityId: i32,
  x: f32,
  y: f32,
  z: f32,
  rx: f32,
  ry: f32,
  rz: f32
): void {
  if (gScPtr == 0 || entityId <= 0) return;
  let entPtr: usize = sceneIrGetEntity(gScPtr, entityId);
  if (entPtr == 0) return;
  let ent: SceneEntity = changetype<SceneEntity>(entPtr);
  ent.d3PosX = x;
  ent.d3PosY = y;
  ent.d3PosZ = z;
  ent.d3RotX = rx;
  ent.d3RotY = ry;
  ent.d3RotZ = rz;
}

export fn plantSetEntityPose2d(entityId: i32, x: f32, y: f32): void {
  if (gScPtr == 0 || entityId <= 0) return;
  let entPtr: usize = sceneIrGetEntity(gScPtr, entityId);
  if (entPtr == 0) return;
  let ent: SceneEntity = changetype<SceneEntity>(entPtr);
  ent.d2X = x;
  ent.d2Y = y;
}

export fn plantRegisterShader(
  kind: i32,
  vertPtr: usize,
  vertLen: i32,
  fragPtr: usize,
  fragLen: i32
): i32 {
  if (gDevPtr == 0) return 0;
  let shId: i32 = gfxCreateShader(gDevPtr, vertPtr, vertLen, fragPtr, fragLen);
  if (shId <= 0) return 0;
  if (kind == 0) {
    gShaderPbrId = shId;
  } else if (kind == 1) {
    gShaderWaterId = shId;
  } else if (kind == 2) {
    gShaderXrayId = shId;
  } else if (kind == 3) {
    gShaderParticlesId = shId;
  } else if (kind == 4) {
    gShaderPickId = shId;
  }
  return shId;
}
