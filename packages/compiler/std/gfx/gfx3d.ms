// SPDX-License-Identifier: AGPL-3.0-or-later
// High-Level 3D Renderer built on RHI (Backend-Agnostic Command Encoding).

import { stdAlloc } from "../alloc/arena";
import { MATH_PI, sqrtF32 } from "../math/elementary";
import { mat4Copy, mat4LookAt, mat4Mul, mat4New, mat4Perspective } from "./math";
import {
  GFX_BLEND_NONE,
  GFX_BUF_INDEX,
  GFX_BUF_UNIFORM,
  GFX_BUF_VERTEX,
  GFX_CULL_BACK,
  GFX_TOPO_TRIANGLES,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCmdBeginPass,
  gfxCmdDraw,
  gfxCmdDrawIndexed,
  gfxCmdEndPass,
  gfxCmdSetIndexBuffer,
  gfxCmdSetPipeline,
  gfxCmdSetUniform,
  gfxCmdSetVertexBuffer,
  gfxCreateBuffer,
  gfxCreateEncoder,
  gfxCreatePipeline,
  GfxDevice,
  gfxEncoderReset,
  gfxWriteVertex,
} from "./rhi";

export struct GfxMesh {
  vbufId: i32;
  ibufId: i32;
  indexCount: i32;
  vertexCount: i32;
}

export struct Gfx3d {
  devPtr: usize;
  encPtr: usize;
  pipeId: i32;
  viewProjPtr: usize;
  lightX: f32;
  lightY: f32;
  lightZ: f32;
  ambient: f32;
  ubufId: i32;
  ubufOffset: i32;
  ubufCap: i32;
  tmpProjPtr: usize;
  tmpViewPtr: usize;
  tmpMvpPtr: usize;
}

export fn gfx3dCreate(devPtr: usize): usize {
  if (devPtr == 0) return 0;
  let ctxPtr: usize = stdAlloc(sizeof(Gfx3d));
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  ctx.devPtr = devPtr;
  ctx.encPtr = gfxCreateEncoder(256);
  ctx.pipeId = gfxCreatePipeline(devPtr, GFX_TOPO_TRIANGLES, GFX_BLEND_NONE, GFX_CULL_BACK, 1);
  ctx.viewProjPtr = mat4New();
  ctx.lightX = 0.57735026 as f32;
  ctx.lightY = 0.57735026 as f32;
  ctx.lightZ = 0.57735026 as f32;
  ctx.ambient = 0.25 as f32;
  ctx.ubufCap = 16384; // 64 draws * 256-byte aligned UBO slots
  ctx.ubufId = gfxCreateBuffer(devPtr, GFX_BUF_UNIFORM, ctx.ubufCap);
  ctx.ubufOffset = 0;
  ctx.tmpProjPtr = mat4New();
  ctx.tmpViewPtr = mat4New();
  ctx.tmpMvpPtr = mat4New();
  return ctxPtr;
}

export fn gfx3dSetCamera(
  ctxPtr: usize,
  ex: f32,
  ey: f32,
  ez: f32,
  cx: f32,
  cy: f32,
  cz: f32,
  fovYDeg: f32,
  zNear: f32,
  zFar: f32
): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  let dev: GfxDevice = changetype<GfxDevice>(ctx.devPtr);
  let aspect: f32 = (dev.width as f32) / (dev.height > 0 ? (dev.height as f32) : (1.0 as f32));
  let fovYRad: f32 = ((fovYDeg as f64) * MATH_PI / 180.0) as f32;
  mat4Perspective(ctx.tmpProjPtr, fovYRad, aspect, zNear, zFar);
  mat4LookAt(
    ctx.tmpViewPtr,
    ex,
    ey,
    ez,
    cx,
    cy,
    cz,
    0.0 as f32,
    1.0 as f32,
    0.0 as f32
  );
  mat4Mul(ctx.viewProjPtr, ctx.tmpProjPtr, ctx.tmpViewPtr);
}

export fn gfx3dSetLightDir(ctxPtr: usize, lx: f32, ly: f32, lz: f32, ambient: f32): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  let len: f32 = sqrtF32(lx * lx + ly * ly + lz * lz);
  if (len > (1.0e-6 as f32)) {
    let inv: f32 = (1.0 as f32) / len;
    ctx.lightX = lx * inv;
    ctx.lightY = ly * inv;
    ctx.lightZ = lz * inv;
  } else {
    ctx.lightX = 0.0 as f32;
    ctx.lightY = 1.0 as f32;
    ctx.lightZ = 0.0 as f32;
  }
  ctx.ambient = ambient;
}

function writeQuadIndices(iPtr: usize, iBase: i32, vBase: i32): void {
  store<i32>(iPtr + ((iBase * 4) as usize), vBase);
  store<i32>(iPtr + (((iBase + 1) * 4) as usize), vBase + 1);
  store<i32>(iPtr + (((iBase + 2) * 4) as usize), vBase + 2);
  store<i32>(iPtr + (((iBase + 3) * 4) as usize), vBase);
  store<i32>(iPtr + (((iBase + 4) * 4) as usize), vBase + 2);
  store<i32>(iPtr + (((iBase + 5) * 4) as usize), vBase + 3);
}

export fn gfx3dCreateCubeMesh(
  ctxPtr: usize,
  size: f32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (ctxPtr == 0) return 0;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  let hs: f32 = size * (0.5 as f32);
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  let meshPtr: usize = stdAlloc(sizeof(GfxMesh));
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  mesh.vertexCount = 24;
  mesh.indexCount = 36;
  mesh.vbufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_VERTEX, 24 * GFX_VERTEX_STRIDE);
  mesh.ibufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_INDEX, 36 * 4);

  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, mesh.vbufId);
  let iPtr: usize = gfxBufferDataPtr(ctx.devPtr, mesh.ibufId);

  // +Z Front
  gfxWriteVertex(vPtr, 0, -hs, -hs,  hs, zero, zero,  one, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 1,  hs, -hs,  hs, zero, zero,  one, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 2,  hs,  hs,  hs, zero, zero,  one, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 3, -hs,  hs,  hs, zero, zero,  one, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 0, 0);

  // -Z Back
  gfxWriteVertex(vPtr, 4,  hs, -hs, -hs, zero, zero, -one, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 5, -hs, -hs, -hs, zero, zero, -one, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 6, -hs,  hs, -hs, zero, zero, -one, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 7,  hs,  hs, -hs, zero, zero, -one, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 6, 4);

  // +X Right
  gfxWriteVertex(vPtr, 8,   hs, -hs,  hs,  one, zero, zero, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 9,   hs, -hs, -hs,  one, zero, zero, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 10,  hs,  hs, -hs,  one, zero, zero, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 11,  hs,  hs,  hs,  one, zero, zero, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 12, 8);

  // -X Left
  gfxWriteVertex(vPtr, 12, -hs, -hs, -hs, -one, zero, zero, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 13, -hs, -hs,  hs, -one, zero, zero, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 14, -hs,  hs,  hs, -one, zero, zero, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 15, -hs,  hs, -hs, -one, zero, zero, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 18, 12);

  // +Y Top
  gfxWriteVertex(vPtr, 16, -hs,  hs,  hs, zero,  one, zero, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 17,  hs,  hs,  hs, zero,  one, zero, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 18,  hs,  hs, -hs, zero,  one, zero, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 19, -hs,  hs, -hs, zero,  one, zero, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 24, 16);

  // -Y Bottom
  gfxWriteVertex(vPtr, 20, -hs, -hs, -hs, zero, -one, zero, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 21,  hs, -hs, -hs, zero, -one, zero, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 22,  hs, -hs,  hs, zero, -one, zero, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 23, -hs, -hs,  hs, zero, -one, zero, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 30, 20);

  return meshPtr;
}

function writeTriFace(
  vPtr: usize,
  vBase: i32,
  x0: f32,
  y0: f32,
  z0: f32,
  x1: f32,
  y1: f32,
  z1: f32,
  x2: f32,
  y2: f32,
  z2: f32,
  r: f32,
  g: f32,
  b: f32
): void {
  let ux: f32 = x1 - x0;
  let uy: f32 = y1 - y0;
  let uz: f32 = z1 - z0;
  let vx: f32 = x2 - x0;
  let vy: f32 = y2 - y0;
  let vz: f32 = z2 - z0;
  let nx: f32 = uy * vz - uz * vy;
  let ny: f32 = uz * vx - ux * vz;
  let nz: f32 = ux * vy - uy * vx;
  let len: f32 = sqrtF32(nx * nx + ny * ny + nz * nz);
  if (len > (1.0e-6 as f32)) {
    let inv: f32 = (1.0 as f32) / len;
    nx = nx * inv;
    ny = ny * inv;
    nz = nz * inv;
  }
  let zero: f32 = 0.0 as f32;
  let half: f32 = 0.5 as f32;
  let one: f32 = 1.0 as f32;
  gfxWriteVertex(vPtr, vBase,     x0, y0, z0, nx, ny, nz, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, vBase + 1, x1, y1, z1, nx, ny, nz, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, vBase + 2, x2, y2, z2, nx, ny, nz, r, g, b, one, half, one);
}

export fn gfx3dCreatePyramidMesh(
  ctxPtr: usize,
  baseSize: f32,
  height: f32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (ctxPtr == 0) return 0;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  let hs: f32 = baseSize * (0.5 as f32);
  let hh: f32 = height * (0.5 as f32);
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  let meshPtr: usize = stdAlloc(sizeof(GfxMesh));
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  mesh.vertexCount = 16;
  mesh.indexCount = 18;
  mesh.vbufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_VERTEX, 16 * GFX_VERTEX_STRIDE);
  mesh.ibufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_INDEX, 18 * 4);

  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, mesh.vbufId);
  let iPtr: usize = gfxBufferDataPtr(ctx.devPtr, mesh.ibufId);

  // 4 triangular sides
  writeTriFace(vPtr, 0, -hs, -hh,  hs,  hs, -hh,  hs, zero, hh, zero, r, g, b); // Front
  writeTriFace(vPtr, 3,  hs, -hh,  hs,  hs, -hh, -hs, zero, hh, zero, r, g, b); // Right
  writeTriFace(vPtr, 6,  hs, -hh, -hs, -hs, -hh, -hs, zero, hh, zero, r, g, b); // Back
  writeTriFace(vPtr, 9, -hs, -hh, -hs, -hs, -hh,  hs, zero, hh, zero, r, g, b); // Left
  for (let i: i32 = 0; i < 12; i += 1) {
    store<i32>(iPtr + ((i * 4) as usize), i);
  }

  // Bottom quad (-Y)
  gfxWriteVertex(vPtr, 12, -hs, -hh, -hs, zero, -one, zero, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 13,  hs, -hh, -hs, zero, -one, zero, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 14,  hs, -hh,  hs, zero, -one, zero, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 15, -hs, -hh,  hs, zero, -one, zero, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 12, 12);

  return meshPtr;
}

export fn gfx3dCreatePlaneMesh(
  ctxPtr: usize,
  size: f32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (ctxPtr == 0) return 0;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  let hs: f32 = size * (0.5 as f32);
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  let meshPtr: usize = stdAlloc(sizeof(GfxMesh));
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  mesh.vertexCount = 4;
  mesh.indexCount = 6;
  mesh.vbufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_VERTEX, 4 * GFX_VERTEX_STRIDE);
  mesh.ibufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_INDEX, 6 * 4);

  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, mesh.vbufId);
  let iPtr: usize = gfxBufferDataPtr(ctx.devPtr, mesh.ibufId);

  gfxWriteVertex(vPtr, 0, -hs, zero,  hs, zero, one, zero, r, g, b, one, zero, zero);
  gfxWriteVertex(vPtr, 1,  hs, zero,  hs, zero, one, zero, r, g, b, one, one,  zero);
  gfxWriteVertex(vPtr, 2,  hs, zero, -hs, zero, one, zero, r, g, b, one, one,  one);
  gfxWriteVertex(vPtr, 3, -hs, zero, -hs, zero, one, zero, r, g, b, one, zero, one);
  writeQuadIndices(iPtr, 0, 0);

  return meshPtr;
}

export fn gfx3dBegin(ctxPtr: usize, clearRgba8: i32): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  ctx.ubufOffset = 0;
  gfxEncoderReset(ctx.encPtr);
  gfxCmdBeginPass(ctx.encPtr, clearRgba8, 1.0 as f32, 0);
  gfxCmdSetPipeline(ctx.encPtr, ctx.pipeId);
}

export fn gfx3dDrawMesh(ctxPtr: usize, meshPtr: usize, modelMatPtr: usize): void {
  if (ctxPtr == 0 || meshPtr == 0) return;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);

  if (modelMatPtr != 0) {
    mat4Mul(ctx.tmpMvpPtr, ctx.viewProjPtr, modelMatPtr);
  } else {
    mat4Copy(ctx.tmpMvpPtr, ctx.viewProjPtr);
  }

  if (ctx.ubufOffset + 256 > ctx.ubufCap) {
    ctx.ubufId = gfxCreateBuffer(ctx.devPtr, GFX_BUF_UNIFORM, ctx.ubufCap);
    ctx.ubufOffset = 0;
  }

  let off: i32 = ctx.ubufOffset;
  let uBase: usize = gfxBufferDataPtr(ctx.devPtr, ctx.ubufId) + (off as usize);
  mat4Copy(uBase, ctx.tmpMvpPtr);
  store<f32>(uBase + 64, ctx.lightX);
  store<f32>(uBase + 68, ctx.lightY);
  store<f32>(uBase + 72, ctx.lightZ);
  store<f32>(uBase + 76, ctx.ambient);
  ctx.ubufOffset = off + 256;

  gfxCmdSetUniform(ctx.encPtr, ctx.ubufId, off, 80);
  gfxCmdSetVertexBuffer(ctx.encPtr, mesh.vbufId, 0);
  if (mesh.ibufId != 0 && mesh.indexCount > 0) {
    gfxCmdSetIndexBuffer(ctx.encPtr, mesh.ibufId, 0);
    gfxCmdDrawIndexed(ctx.encPtr, mesh.indexCount, 0, 0);
  } else {
    gfxCmdDraw(ctx.encPtr, mesh.vertexCount, 0);
  }
}

export fn gfx3dEnd(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  gfxCmdEndPass(ctx.encPtr);
}

export fn gfx3dEncoder(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  let ctx: Gfx3d = changetype<Gfx3d>(ctxPtr);
  return ctx.encPtr;
}
