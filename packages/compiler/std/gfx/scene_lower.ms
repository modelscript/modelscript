// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript SceneIr -> RHI Frame Lowering (Entities, Materials, & 3D Routes).

import { sqrtF32 } from "../math/elementary";
import {
  mat4Copy,
  mat4Identity,
  mat4Mul,
  mat4New,
  mat4RotateX,
  mat4RotateY,
  mat4RotateZ,
  mat4Scale,
  mat4Translate,
} from "./math";
import {
  GFX_BLEND_NONE,
  GFX_BUF_INDEX,
  GFX_BUF_UNIFORM,
  GFX_BUF_VERTEX,
  GFX_CULL_BACK,
  GFX_TEX_SLOT_ALBEDO,
  GFX_TEX_SLOT_METALLIC_ROUGH,
  GFX_TEX_SLOT_NORMAL,
  GFX_TOPO_TRIANGLES,
  GFX_UBO_PBR_STRIDE,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCmdBeginPass,
  gfxCmdDrawIndexed,
  gfxCmdEndPass,
  gfxCmdSetIndexBuffer,
  gfxCmdSetPipeline,
  gfxCmdSetShader,
  gfxCmdSetTextureSlot,
  gfxCmdSetUniform,
  gfxCmdSetVertexBuffer,
  gfxCmdSetViewport,
  gfxCreateBuffer,
  gfxCreatePipeline,
  gfxWriteVertex,
} from "./rhi";
import {
  SceneCameraStop,
  SceneEntity,
  SceneIr,
  SceneMaterial,
  SceneRoute,
  sceneIrGetCameraStop,
  sceneIrGetEntity,
  sceneIrGetMaterial,
  sceneIrGetRoute,
} from "./scene_ir";
import { MAT_FLAG_XRAY } from "./view";

function writeQuadIdx(iPtr: usize, iBase: i32, vBase: i32): void {
  store<i32>(iPtr + ((iBase * 4) as usize), vBase);
  store<i32>(iPtr + (((iBase + 1) * 4) as usize), vBase + 1);
  store<i32>(iPtr + (((iBase + 2) * 4) as usize), vBase + 2);
  store<i32>(iPtr + (((iBase + 3) * 4) as usize), vBase);
  store<i32>(iPtr + (((iBase + 4) * 4) as usize), vBase + 2);
  store<i32>(iPtr + (((iBase + 5) * 4) as usize), vBase + 3);
}

function createUnitCubeIndices(devPtr: usize): i32 {
  let ibufId: i32 = gfxCreateBuffer(devPtr, GFX_BUF_INDEX, 36 * 4);
  if (ibufId <= 0) return 0;
  let iPtr: usize = gfxBufferDataPtr(devPtr, ibufId);
  if (iPtr == 0) return 0;
  writeQuadIdx(iPtr, 0, 0);
  writeQuadIdx(iPtr, 6, 4);
  writeQuadIdx(iPtr, 12, 8);
  writeQuadIdx(iPtr, 18, 12);
  writeQuadIdx(iPtr, 24, 16);
  writeQuadIdx(iPtr, 30, 20);
  return ibufId;
}

function createUnitCubeVertices(devPtr: usize, r: f32, g: f32, b: f32, a: f32): i32 {
  let vbufId: i32 = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, 24 * GFX_VERTEX_STRIDE);
  if (vbufId <= 0) return 0;
  let vPtr: usize = gfxBufferDataPtr(devPtr, vbufId);
  if (vPtr == 0) return 0;
  let hs: f32 = 0.5 as f32;
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  // +Z Front
  gfxWriteVertex(vPtr, 0, -hs, -hs,  hs, zero, zero,  one, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 1,  hs, -hs,  hs, zero, zero,  one, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 2,  hs,  hs,  hs, zero, zero,  one, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 3, -hs,  hs,  hs, zero, zero,  one, r, g, b, a, zero, one);

  // -Z Back
  gfxWriteVertex(vPtr, 4,  hs, -hs, -hs, zero, zero, -one, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 5, -hs, -hs, -hs, zero, zero, -one, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 6, -hs,  hs, -hs, zero, zero, -one, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 7,  hs,  hs, -hs, zero, zero, -one, r, g, b, a, zero, one);

  // +X Right
  gfxWriteVertex(vPtr, 8,   hs, -hs,  hs,  one, zero, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 9,   hs, -hs, -hs,  one, zero, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 10,  hs,  hs, -hs,  one, zero, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 11,  hs,  hs,  hs,  one, zero, zero, r, g, b, a, zero, one);

  // -X Left
  gfxWriteVertex(vPtr, 12, -hs, -hs, -hs, -one, zero, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 13, -hs, -hs,  hs, -one, zero, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 14, -hs,  hs,  hs, -one, zero, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 15, -hs,  hs, -hs, -one, zero, zero, r, g, b, a, zero, one);

  // +Y Top
  gfxWriteVertex(vPtr, 16, -hs,  hs,  hs, zero,  one, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 17,  hs,  hs,  hs, zero,  one, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 18,  hs,  hs, -hs, zero,  one, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 19, -hs,  hs, -hs, zero,  one, zero, r, g, b, a, zero, one);

  // -Y Bottom
  gfxWriteVertex(vPtr, 20, -hs, -hs, -hs, zero, -one, zero, r, g, b, a, zero, zero);
  gfxWriteVertex(vPtr, 21,  hs, -hs, -hs, zero, -one, zero, r, g, b, a, one,  zero);
  gfxWriteVertex(vPtr, 22,  hs, -hs,  hs, zero, -one, zero, r, g, b, a, one,  one);
  gfxWriteVertex(vPtr, 23, -hs, -hs,  hs, zero, -one, zero, r, g, b, a, zero, one);

  return vbufId;
}

function writePbrUbo(
  uBase: usize,
  mvpPtr: usize,
  modelPtr: usize,
  lightVpPtr: usize,
  camX: f32,
  camY: f32,
  camZ: f32,
  timeSec: f32,
  lx: f32,
  ly: f32,
  lz: f32,
  ambient: f32,
  metallic: f32,
  roughness: f32,
  xrayFactor: f32,
  flags: f32,
  entityIdVal: f32
): void {
  mat4Copy(uBase, mvpPtr);
  mat4Copy(uBase + 64, modelPtr);
  mat4Copy(uBase + 128, lightVpPtr);

  // 48..51: camPos.xyz, time
  store<f32>(uBase + 192, camX);
  store<f32>(uBase + 196, camY);
  store<f32>(uBase + 200, camZ);
  store<f32>(uBase + 204, timeSec);

  // 52..55: lightDir.xyz, ambient
  store<f32>(uBase + 208, lx);
  store<f32>(uBase + 212, ly);
  store<f32>(uBase + 216, lz);
  store<f32>(uBase + 220, ambient);

  // 56..59: metallic, roughness, xrayFactor, flags
  store<f32>(uBase + 224, metallic);
  store<f32>(uBase + 228, roughness);
  store<f32>(uBase + 232, xrayFactor);
  store<f32>(uBase + 236, flags);

  // 60..63: entityId + padding
  let zero: f32 = 0.0 as f32;
  store<f32>(uBase + 240, entityIdVal);
  store<f32>(uBase + 244, zero);
  store<f32>(uBase + 248, zero);
  store<f32>(uBase + 252, zero);
}

function buildSegmentModelMatrix(
  out: usize,
  x0: f32,
  y0: f32,
  z0: f32,
  x1: f32,
  y1: f32,
  z1: f32,
  thickness: f32
): i32 {
  let dx: f32 = x1 - x0;
  let dy: f32 = y1 - y0;
  let dz: f32 = z1 - z0;
  let len: f32 = sqrtF32(dx * dx + dy * dy + dz * dz);
  if (len <= (1.0e-5 as f32)) return 0;

  let invL: f32 = (1.0 as f32) / len;
  let fx: f32 = dx * invL;
  let fy: f32 = dy * invL;
  let fz: f32 = dz * invL;

  // Pick a non-collinear up reference
  let ux: f32 = 0.0 as f32;
  let uy: f32 = 1.0 as f32;
  let uz: f32 = 0.0 as f32;
  let absFy: f32 = fy < (0.0 as f32) ? -fy : fy;
  if (absFy > (0.98 as f32)) {
    ux = 1.0 as f32;
    uy = 0.0 as f32;
    uz = 0.0 as f32;
  }

  // right = normalize(up x fwd)
  let rx: f32 = uy * fz - uz * fy;
  let ry: f32 = uz * fx - ux * fz;
  let rz: f32 = ux * fy - uy * fx;
  let rLen: f32 = sqrtF32(rx * rx + ry * ry + rz * rz);
  if (rLen > (1.0e-6 as f32)) {
    let invR: f32 = (1.0 as f32) / rLen;
    rx = rx * invR;
    ry = ry * invR;
    rz = rz * invR;
  } else {
    rx = 1.0 as f32;
    ry = 0.0 as f32;
    rz = 0.0 as f32;
  }

  // trueUp = fwd x right
  let tx: f32 = fy * rz - fz * ry;
  let ty: f32 = fz * rx - fx * rz;
  let tz: f32 = fx * ry - fy * rx;

  let half: f32 = 0.5 as f32;
  let mx: f32 = (x0 + x1) * half;
  let my: f32 = (y0 + y1) * half;
  let mz: f32 = (z0 + z1) * half;
  let zero: f32 = 0.0 as f32;

  // Column 0 (right * thickness)
  store<f32>(out,      rx * thickness);
  store<f32>(out + 4,  ry * thickness);
  store<f32>(out + 8,  rz * thickness);
  store<f32>(out + 12, zero);

  // Column 1 (trueUp * thickness)
  store<f32>(out + 16, tx * thickness);
  store<f32>(out + 20, ty * thickness);
  store<f32>(out + 24, tz * thickness);
  store<f32>(out + 28, zero);

  // Column 2 (fwd * len)
  store<f32>(out + 32, fx * len);
  store<f32>(out + 36, fy * len);
  store<f32>(out + 40, fz * len);
  store<f32>(out + 44, zero);

  // Column 3 (midpoint)
  store<f32>(out + 48, mx);
  store<f32>(out + 52, my);
  store<f32>(out + 56, mz);
  store<f32>(out + 60, 1.0 as f32);

  return 1;
}

function countRouteSegments(scPtr: usize, routeCount: i32): i32 {
  let total: i32 = 0;
  for (let i: i32 = 1; i <= routeCount; i += 1) {
    let rPtr: usize = sceneIrGetRoute(scPtr, i);
    if (rPtr == 0) continue;
    let rt: SceneRoute = changetype<SceneRoute>(rPtr);
    if (rt.pts3dCount >= 2 && rt.pts3dPtr != 0) {
      total += rt.pts3dCount - 1;
    } else if (rt.fromEntityId > 0 && rt.toEntityId > 0 && rt.fromEntityId != rt.toEntityId) {
      total += 1;
    }
  }
  return total;
}

function createColoredCubeForRgba(devPtr: usize, rgba: i32): i32 {
  let inv255: f32 = (1.0 as f32) / (255.0 as f32);
  let topByte: i32 = (rgba >> 24) & 255;
  let r: f32 = 1.0 as f32;
  let g: f32 = 1.0 as f32;
  let b: f32 = 1.0 as f32;
  let a: f32 = 1.0 as f32;
  if (topByte == 0) {
    // 0xRRGGBB literal
    r = (((rgba >> 16) & 255) as f32) * inv255;
    g = (((rgba >> 8) & 255) as f32) * inv255;
    b = ((rgba & 255) as f32) * inv255;
  } else {
    // Little-endian RGBA8 (R | G<<8 | B<<16 | A<<24)
    r = ((rgba & 255) as f32) * inv255;
    g = (((rgba >> 8) & 255) as f32) * inv255;
    b = (((rgba >> 16) & 255) as f32) * inv255;
    a = (topByte as f32) * inv255;
  }
  return createUnitCubeVertices(devPtr, r, g, b, a);
}

export fn sceneLowerFrame(
  devPtr: usize,
  encPtr: usize,
  scPtr: usize,
  viewProjPtr: usize,
  shaderId: i32,
  clearRgba: i32,
  vpX: i32,
  vpY: i32,
  vpW: i32,
  vpH: i32,
  timeSec: f32
): i32 {
  if (devPtr == 0 || encPtr == 0 || scPtr == 0) return -1;
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let entCount: i32 = sc.entityCount > 0 ? sc.entityCount : 0;
  let routeCount: i32 = sc.routeCount > 0 ? sc.routeCount : 0;

  let routeSegs: i32 = countRouteSegments(scPtr, routeCount);
  let maxSlots: i32 = entCount + routeSegs;
  let allocSlots: i32 = maxSlots > 0 ? maxSlots : 1;

  let ubufId: i32 = gfxCreateBuffer(devPtr, GFX_BUF_UNIFORM, allocSlots * GFX_UBO_PBR_STRIDE);
  if (ubufId <= 0) return -1;
  let ubufBase: usize = gfxBufferDataPtr(devPtr, ubufId);
  if (ubufBase == 0) return -1;

  let pipeId: i32 = gfxCreatePipeline(devPtr, GFX_TOPO_TRIANGLES, GFX_BLEND_NONE, GFX_CULL_BACK, 1);
  let cubeIbufId: i32 = createUnitCubeIndices(devPtr);
  let defaultVbufId: i32 = createUnitCubeVertices(devPtr, 1.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32);
  let routeVbufId: i32 = createUnitCubeVertices(
    devPtr,
    0.22 as f32,
    0.74 as f32,
    0.97 as f32,
    1.0 as f32
  );

  let modelMat: usize = mat4New();
  let mvpMat: usize = mat4New();
  let lightVpMat: usize = mat4New();
  mat4Identity(lightVpMat);
  let tmpA: usize = mat4New();
  let tmpB: usize = mat4New();
  let tMat: usize = mat4New();
  let sMat: usize = mat4New();
  let rxMat: usize = mat4New();
  let ryMat: usize = mat4New();
  let rzMat: usize = mat4New();

  let lx: f32 = 0.57735026 as f32;
  let ly: f32 = 0.57735026 as f32;
  let lz: f32 = 0.57735026 as f32;
  let ambient: f32 = 0.25 as f32;

  let camX: f32 = 0.0 as f32;
  let camY: f32 = 0.0 as f32;
  let camZ: f32 = 0.0 as f32;
  if (sc.camStopCount > 0) {
    let camPtr: usize = sceneIrGetCameraStop(scPtr, 1);
    if (camPtr != 0) {
      let cam: SceneCameraStop = changetype<SceneCameraStop>(camPtr);
      camX = cam.eyeX;
      camY = cam.eyeY;
      camZ = cam.eyeZ;
    }
  }

  gfxCmdBeginPass(encPtr, clearRgba, 1.0 as f32, 0);
  gfxCmdSetViewport(encPtr, vpX, vpY, vpW, vpH);
  gfxCmdSetPipeline(encPtr, pipeId);
  if (shaderId > 0) {
    gfxCmdSetShader(encPtr, shaderId);
  }

  let slotIdx: i32 = 0;

  // Lower entities
  for (let i: i32 = 1; i <= entCount; i += 1) {
    let entPtr: usize = sceneIrGetEntity(scPtr, i);
    if (entPtr == 0) continue;
    let ent: SceneEntity = changetype<SceneEntity>(entPtr);

    mat4Scale(sMat, ent.d3ScaleX, ent.d3ScaleY, ent.d3ScaleZ);
    mat4RotateX(rxMat, ent.d3RotX);
    mat4RotateY(ryMat, ent.d3RotY);
    mat4RotateZ(rzMat, ent.d3RotZ);
    mat4Translate(tMat, ent.d3PosX, ent.d3PosY, ent.d3PosZ);
    mat4Mul(tmpA, rxMat, sMat);
    mat4Mul(tmpB, ryMat, tmpA);
    mat4Mul(tmpA, rzMat, tmpB);
    mat4Mul(modelMat, tMat, tmpA);

    if (viewProjPtr != 0) {
      mat4Mul(mvpMat, viewProjPtr, modelMat);
    } else {
      mat4Copy(mvpMat, modelMat);
    }

    let metallic: f32 = 0.0 as f32;
    let roughness: f32 = 0.5 as f32;
    let xrayFactor: f32 = 0.0 as f32;
    let matFlags: f32 = 0.0 as f32;
    let vbufId: i32 = defaultVbufId;

    if (ent.matId > 0) {
      let matPtr: usize = sceneIrGetMaterial(scPtr, ent.matId);
      if (matPtr != 0) {
        let mat: SceneMaterial = changetype<SceneMaterial>(matPtr);
        metallic = mat.metallic;
        roughness = mat.roughness;
        if ((mat.flags & MAT_FLAG_XRAY) != 0) {
          xrayFactor = 0.35 as f32;
        }
        matFlags = mat.flags as f32;
        if (mat.albedoTexId > 0) {
          gfxCmdSetTextureSlot(encPtr, GFX_TEX_SLOT_ALBEDO, mat.albedoTexId);
        }
        if (mat.normalTexId > 0) {
          gfxCmdSetTextureSlot(encPtr, GFX_TEX_SLOT_NORMAL, mat.normalTexId);
        }
        if (mat.roughTexId > 0) {
          gfxCmdSetTextureSlot(encPtr, GFX_TEX_SLOT_METALLIC_ROUGH, mat.roughTexId);
        }
        if (mat.albedoRgba != 0) {
          vbufId = createColoredCubeForRgba(devPtr, mat.albedoRgba);
        }
      }
    }

    let uboOff: i32 = slotIdx * GFX_UBO_PBR_STRIDE;
    let uBase: usize = ubufBase + (uboOff as usize);
    writePbrUbo(
      uBase,
      mvpMat,
      modelMat,
      lightVpMat,
      camX,
      camY,
      camZ,
      timeSec,
      lx,
      ly,
      lz,
      ambient,
      metallic,
      roughness,
      xrayFactor,
      matFlags,
      ent.id as f32
    );

    gfxCmdSetUniform(encPtr, ubufId, uboOff, GFX_UBO_PBR_STRIDE);
    gfxCmdSetVertexBuffer(encPtr, vbufId, 0);
    gfxCmdSetIndexBuffer(encPtr, cubeIbufId, 0);
    gfxCmdDrawIndexed(encPtr, 36, 0, 0);
    slotIdx += 1;
  }

  // Lower 3D routes
  for (let rIdx: i32 = 1; rIdx <= routeCount; rIdx += 1) {
    let rPtr: usize = sceneIrGetRoute(scPtr, rIdx);
    if (rPtr == 0) continue;
    let rt: SceneRoute = changetype<SceneRoute>(rPtr);
    let diam: f32 = rt.diameter > (0.001 as f32) ? rt.diameter : (0.1 as f32);

    if (rt.pts3dCount >= 2 && rt.pts3dPtr != 0) {
      for (let s: i32 = 0; s < rt.pts3dCount - 1; s += 1) {
        if (slotIdx >= allocSlots) break;
        let p0: usize = rt.pts3dPtr + ((s * 12) as usize);
        let p1: usize = rt.pts3dPtr + (((s + 1) * 12) as usize);
        let ok: i32 = buildSegmentModelMatrix(
          modelMat,
          load<f32>(p0),
          load<f32>(p0 + 4),
          load<f32>(p0 + 8),
          load<f32>(p1),
          load<f32>(p1 + 4),
          load<f32>(p1 + 8),
          diam
        );
        if (ok != 0) {
          if (viewProjPtr != 0) {
            mat4Mul(mvpMat, viewProjPtr, modelMat);
          } else {
            mat4Copy(mvpMat, modelMat);
          }
          let uboOff: i32 = slotIdx * GFX_UBO_PBR_STRIDE;
          let uBase: usize = ubufBase + (uboOff as usize);
          writePbrUbo(
            uBase,
            mvpMat,
            modelMat,
            lightVpMat,
            camX,
            camY,
            camZ,
            timeSec,
            lx,
            ly,
            lz,
            ambient,
            0.3 as f32,
            0.4 as f32,
            0.0 as f32,
            0.0 as f32,
            0.0 as f32
          );
          gfxCmdSetUniform(encPtr, ubufId, uboOff, GFX_UBO_PBR_STRIDE);
          gfxCmdSetVertexBuffer(encPtr, routeVbufId, 0);
          gfxCmdSetIndexBuffer(encPtr, cubeIbufId, 0);
          gfxCmdDrawIndexed(encPtr, 36, 0, 0);
          slotIdx += 1;
        }
      }
    } else if (rt.fromEntityId > 0 && rt.toEntityId > 0 && rt.fromEntityId != rt.toEntityId) {
      if (slotIdx < allocSlots) {
        let fromPtr: usize = sceneIrGetEntity(scPtr, rt.fromEntityId);
        let toPtr: usize = sceneIrGetEntity(scPtr, rt.toEntityId);
        if (fromPtr != 0 && toPtr != 0) {
          let fromEnt: SceneEntity = changetype<SceneEntity>(fromPtr);
          let toEnt: SceneEntity = changetype<SceneEntity>(toPtr);
          let ok: i32 = buildSegmentModelMatrix(
            modelMat,
            fromEnt.d3PosX,
            fromEnt.d3PosY,
            fromEnt.d3PosZ,
            toEnt.d3PosX,
            toEnt.d3PosY,
            toEnt.d3PosZ,
            diam
          );
          if (ok != 0) {
            if (viewProjPtr != 0) {
              mat4Mul(mvpMat, viewProjPtr, modelMat);
            } else {
              mat4Copy(mvpMat, modelMat);
            }
            let uboOff: i32 = slotIdx * GFX_UBO_PBR_STRIDE;
            let uBase: usize = ubufBase + (uboOff as usize);
            writePbrUbo(
              uBase,
              mvpMat,
              modelMat,
              lightVpMat,
              camX,
              camY,
              camZ,
              timeSec,
              lx,
              ly,
              lz,
              ambient,
              0.3 as f32,
              0.4 as f32,
              0.0 as f32,
              0.0 as f32,
              0.0 as f32
            );
            gfxCmdSetUniform(encPtr, ubufId, uboOff, GFX_UBO_PBR_STRIDE);
            gfxCmdSetVertexBuffer(encPtr, routeVbufId, 0);
            gfxCmdSetIndexBuffer(encPtr, cubeIbufId, 0);
            gfxCmdDrawIndexed(encPtr, 36, 0, 0);
            slotIdx += 1;
          }
        }
      }
    }
  }

  gfxCmdEndPass(encPtr);
  return slotIdx;
}
