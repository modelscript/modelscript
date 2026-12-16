// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end 2D + 3D + GFX1 command buffer test for std/gfx.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  mat4Identity,
  mat4Mul,
  mat4New,
  mat4RotateY,
  mat4Translate,
  packRgba8Bytes,
} from "../std/gfx/math";
import {
  GFX_BACKEND_SOFT,
  GFX_BACKEND_VULKAN,
  GFX_BLEND_NONE,
  GFX_BUF_INDEX,
  GFX_BUF_UNIFORM,
  GFX_BUF_VERTEX,
  GFX_CULL_NONE,
  GFX_DEPTH_TEST,
  GFX_FMT_BGRA8,
  GFX_FMT_RGBA8,
  GFX_MSAA_4X,
  GFX_TEX_FILTER_LINEAR,
  GFX_TEX_MIPMAP,
  GFX_TEX_RENDER_TARGET,
  GFX_TOPO_TRIANGLES,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCmdBeginPass,
  gfxCmdDraw,
  gfxCmdDrawIndexedInstanced,
  gfxCmdDrawInstanced,
  gfxCmdEndPass,
  gfxCmdSetIndexBuffer,
  gfxCmdSetPipeline,
  gfxCmdSetRenderTarget,
  gfxCmdSetTexture,
  gfxCmdSetUniform,
  gfxCmdSetVertexBuffer,
  gfxCreateBuffer,
  gfxCreateDevice,
  gfxCreateEncoder,
  gfxCreatePipeline,
  gfxCreateTexture,
  gfxImportExternalTexture,
  gfxTextureDataPtr,
  gfxWriteTexture,
  gfxWriteVertex,
} from "../std/gfx/rhi";
import {
  gfxSoftBlitToLfb,
  gfxSoftChecksum,
  gfxSoftCountNonBgPixels,
  gfxSoftGetPixel,
  gfxSoftSubmit,
} from "../std/gfx/backend_soft";
import {
  gfx2dBegin,
  gfx2dCreate,
  gfx2dDrawLine,
  gfx2dDrawText,
  gfx2dDrawTexturedRect,
  gfx2dEncoder,
  gfx2dFillCircle,
  gfx2dFillRect,
  gfx2dFillTriangle,
  gfx2dFlush,
  gfx2dStrokeRect,
} from "../std/gfx/gfx2d";
import {
  gfx3dBegin,
  gfx3dCreate,
  gfx3dCreateCubeMesh,
  gfx3dCreatePlaneMesh,
  gfx3dCreatePyramidMesh,
  gfx3dDrawMesh,
  gfx3dEncoder,
  gfx3dEnd,
  gfx3dSetCamera,
  gfx3dSetLightDir,
} from "../std/gfx/gfx3d";
import {
  GFX1_MAGIC,
  TEX1_MAGIC,
  gfxVulkanSerializeCmdBuf,
  gfxVulkanWriteCmdBuf,
} from "../std/gfx/backend_vulkan";

export fn runGfx2d3dTest(): i32 {
  stdArenaInit(128);

  let bg: i32 = packRgba8Bytes(15, 23, 42, 255); // #0f172a

  // 1. 2D Graphics + Texture + Zero-Copy External Texture + 5x7 Text Test
  let dev2d: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 128, 128);
  if (dev2d == 0) return 1;
  let g2d: usize = gfx2dCreate(dev2d, 256);
  if (g2d == 0) return 2;

  let texRgba: i32 = gfxCreateTexture(dev2d, 2, 2, GFX_FMT_RGBA8);
  let texSrc: usize = stdAlloc(16);
  store<i32>(texSrc + 0, packRgba8Bytes(255, 64, 64, 255));
  store<i32>(texSrc + 4, packRgba8Bytes(64, 255, 64, 255));
  store<i32>(texSrc + 8, packRgba8Bytes(64, 64, 255, 255));
  store<i32>(texSrc + 12, packRgba8Bytes(255, 255, 64, 255));
  gfxWriteTexture(dev2d, texRgba, texSrc, 16);

  let extBgraBuf: usize = stdAlloc(16);
  store<i32>(extBgraBuf + 0, 0xFFFF8020);
  store<i32>(extBgraBuf + 4, 0xFF20FF80);
  store<i32>(extBgraBuf + 8, 0xFF8020FF);
  store<i32>(extBgraBuf + 12, 0xFFFFFFFF);
  let texExt: i32 = gfxImportExternalTexture(dev2d, 2, 2, GFX_FMT_BGRA8, extBgraBuf);
  if (texRgba <= 0 || texExt <= 0) return 15;

  gfx2dBegin(g2d, bg);
  gfx2dFillRect(g2d, 10.0 as f32, 10.0 as f32, 40.0 as f32, 30.0 as f32, 1.0 as f32, 0.2 as f32, 0.2 as f32, 1.0 as f32);
  gfx2dStrokeRect(g2d, 8.0 as f32, 8.0 as f32, 44.0 as f32, 34.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32);
  gfx2dFillTriangle(g2d, 70.0 as f32, 20.0 as f32, 110.0 as f32, 20.0 as f32, 90.0 as f32, 60.0 as f32, 0.2 as f32, 0.9 as f32, 0.3 as f32, 1.0 as f32);
  gfx2dFillCircle(g2d, 64.0 as f32, 92.0 as f32, 20.0 as f32, 24, 0.2 as f32, 0.6 as f32, 1.0 as f32, 1.0 as f32);
  gfx2dDrawTexturedRect(
    g2d, texRgba,
    10.0 as f32, 52.0 as f32, 20.0 as f32, 20.0 as f32,
    0.0 as f32, 0.0 as f32, 1.0 as f32, 1.0 as f32,
    1.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32
  );
  gfx2dDrawTexturedRect(
    g2d, texExt,
    96.0 as f32, 76.0 as f32, 20.0 as f32, 20.0 as f32,
    0.0 as f32, 0.0 as f32, 1.0 as f32, 1.0 as f32,
    1.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32
  );
  gfx2dDrawText(g2d, "GFX OK" as usize, 6, 8.0 as f32, 114.0 as f32, 2.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32, 1.0 as f32);
  gfx2dDrawLine(g2d, 0.0 as f32, 0.0 as f32, 127.0 as f32, 127.0 as f32, 1.0 as f32, 0.9 as f32, 0.1 as f32, 1.0 as f32);
  gfx2dFlush(g2d);
  gfxSoftSubmit(dev2d, gfx2dEncoder(g2d));

  let nonBg2d: i32 = gfxSoftCountNonBgPixels(dev2d, bg);
  if (nonBg2d < 2000) return 3;
  let rectPx: i32 = gfxSoftGetPixel(dev2d, 25, 25);
  if (rectPx == bg) return 4;
  let circlePx: i32 = gfxSoftGetPixel(dev2d, 64, 92);
  if (circlePx == bg) return 5;
  let texPx: i32 = gfxSoftGetPixel(dev2d, 14, 56);
  if (texPx == bg) return 16;
  if (gfxVulkanWriteCmdBuf(dev2d, gfx2dEncoder(g2d), "dist/tmp_gfx_2d.gfxcmd" as usize, 22) != 0) return 17;

  // 2. 3D Graphics Test (Cube + Pyramid + Ground Plane + Depth Test + Lighting)
  let dev3d: usize = gfxCreateDevice(GFX_BACKEND_VULKAN, 128, 128);
  if (dev3d == 0) return 6;
  let g3d: usize = gfx3dCreate(dev3d);
  if (g3d == 0) return 7;

  gfx3dSetCamera(
    g3d,
    0.0 as f32, 1.6 as f32, 4.2 as f32,
    0.0 as f32, 0.0 as f32, 0.0 as f32,
    55.0 as f32,
    0.1 as f32,
    50.0 as f32
  );
  gfx3dSetLightDir(g3d, 0.5 as f32, 0.8 as f32, 0.6 as f32, 0.25 as f32);

  let plane: usize = gfx3dCreatePlaneMesh(g3d, 4.0 as f32, 0.25 as f32, 0.35 as f32, 0.45 as f32);
  let cube: usize = gfx3dCreateCubeMesh(g3d, 1.2 as f32, 0.95 as f32, 0.45 as f32, 0.2 as f32);
  let pyr: usize = gfx3dCreatePyramidMesh(g3d, 1.1 as f32, 1.3 as f32, 0.2 as f32, 0.85 as f32, 0.55 as f32);

  let mPlane: usize = mat4New();
  mat4Translate(mPlane, 0.0 as f32, -0.8 as f32, 0.0 as f32);

  let mRot: usize = mat4New();
  let mTrans: usize = mat4New();
  let mCube: usize = mat4New();
  mat4RotateY(mRot, 0.55 as f32);
  mat4Translate(mTrans, -0.85 as f32, 0.0 as f32, 0.0 as f32);
  mat4Mul(mCube, mTrans, mRot);

  let mPyr: usize = mat4New();
  mat4Translate(mTrans, 0.95 as f32, 0.05 as f32, 0.2 as f32);
  mat4RotateY(mRot, -0.35 as f32);
  mat4Mul(mPyr, mTrans, mRot);

  gfx3dBegin(g3d, bg);
  gfx3dDrawMesh(g3d, plane, mPlane);
  gfx3dDrawMesh(g3d, cube, mCube);
  gfx3dDrawMesh(g3d, pyr, mPyr);
  gfx3dEnd(g3d);

  // Software rasterizer verification of 3D pass
  gfxSoftSubmit(dev3d, gfx3dEncoder(g3d));
  let nonBg3d: i32 = gfxSoftCountNonBgPixels(dev3d, bg);
  if (nonBg3d < 1000) return 8;
  if (gfxSoftChecksum(dev3d) == 0) return 9;

  // LFB BGRA blit check
  let lfb: usize = stdAlloc(128 * 128 * 4);
  gfxSoftBlitToLfb(dev3d, lfb, 128, 1);
  if (load<i32>(lfb) == 0) return 10;

  // 3. Serialize GFX1 command buffer and write dist/tmp_gfx.gfxcmd for vk-gfx & wgpu-bridge
  let lenBox: usize = stdAlloc(4);
  let cmdPtr: usize = gfxVulkanSerializeCmdBuf(dev3d, gfx3dEncoder(g3d), lenBox);
  if (cmdPtr == 0) return 11;
  if (load<i32>(cmdPtr) != GFX1_MAGIC) return 12;
  let cmdBytes: i32 = load<i32>(lenBox);
  if (cmdBytes < 64) return 13;

  let wrc: i32 = gfxVulkanWriteCmdBuf(dev3d, gfx3dEncoder(g3d), "dist/tmp_gfx.gfxcmd" as usize, 19);
  if (wrc != 0) return 14;

  // 4. Instanced Draw & Linear Texture Filtering Test
  let devInst: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 64, 64);
  if (devInst == 0) return 18;
  let texLin: i32 = gfxCreateTexture(devInst, 2, 2, GFX_FMT_RGBA8 | GFX_TEX_FILTER_LINEAR);
  if (texLin <= 0) return 19;
  let linSrc: usize = stdAlloc(16);
  store<i32>(linSrc + 0, packRgba8Bytes(255, 0, 0, 255));
  store<i32>(linSrc + 4, packRgba8Bytes(0, 0, 255, 255));
  store<i32>(linSrc + 8, packRgba8Bytes(0, 255, 0, 255));
  store<i32>(linSrc + 12, packRgba8Bytes(255, 255, 255, 255));
  gfxWriteTexture(devInst, texLin, linSrc, 16);

  let pipeInst: i32 = gfxCreatePipeline(devInst, GFX_TOPO_TRIANGLES, GFX_BLEND_NONE, GFX_CULL_NONE, 0);
  let vbufInst: i32 = gfxCreateBuffer(devInst, GFX_BUF_VERTEX, 6 * GFX_VERTEX_STRIDE);
  let ibufInst: i32 = gfxCreateBuffer(devInst, GFX_BUF_INDEX, 24);
  let ubufInst: i32 = gfxCreateBuffer(devInst, GFX_BUF_UNIFORM, 64);
  if (pipeInst <= 0 || vbufInst <= 0 || ibufInst <= 0 || ubufInst <= 0) return 20;

  let vpInst: usize = gfxBufferDataPtr(devInst, vbufInst);
  let ipInst: usize = gfxBufferDataPtr(devInst, ibufInst);
  let upInst: usize = gfxBufferDataPtr(devInst, ubufInst);
  mat4Identity(upInst);

  let z0: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  let halfNeg: f32 = -0.5 as f32;
  let halfPos: f32 = 0.5 as f32;
  gfxWriteVertex(vpInst, 0, halfNeg, halfPos, z0, z0, z0, z0, one, one, one, one, z0, z0);
  gfxWriteVertex(vpInst, 1, halfPos, halfPos, z0, z0, z0, z0, one, one, one, one, one, z0);
  gfxWriteVertex(vpInst, 2, halfPos, halfNeg, z0, z0, z0, z0, one, one, one, one, one, one);
  gfxWriteVertex(vpInst, 3, halfNeg, halfPos, z0, z0, z0, z0, one, one, one, one, z0, z0);
  gfxWriteVertex(vpInst, 4, halfPos, halfNeg, z0, z0, z0, z0, one, one, one, one, one, one);
  gfxWriteVertex(vpInst, 5, halfNeg, halfNeg, z0, z0, z0, z0, one, one, one, one, z0, one);
  for (let ii: i32 = 0; ii < 6; ii += 1) {
    store<i32>(ipInst + ((ii * 4) as usize), ii);
  }

  let encInst: usize = gfxCreateEncoder(16);
  gfxCmdBeginPass(encInst, bg, one, 0);
  gfxCmdSetPipeline(encInst, pipeInst);
  gfxCmdSetUniform(encInst, ubufInst, 0, 64);
  gfxCmdSetVertexBuffer(encInst, vbufInst, 0);
  gfxCmdSetIndexBuffer(encInst, ibufInst, 0);
  gfxCmdSetTexture(encInst, texLin);
  gfxCmdDrawInstanced(encInst, 6, 2, 0, 0);
  gfxCmdDrawIndexedInstanced(encInst, 6, 2, 0, 0);
  gfxCmdEndPass(encInst);

  gfxSoftSubmit(devInst, encInst);
  let nonBgInst: i32 = gfxSoftCountNonBgPixels(devInst, bg);
  if (nonBgInst < 500) return 21;

  // Center pixel (32, 32) samples u~0.516, v~0.516 -> bilinearly blended across all 4 texels.
  let centerPx: i32 = gfxSoftGetPixel(devInst, 32, 32);
  let cr: i32 = centerPx & 255;
  let cg: i32 = (centerPx >> 8) & 255;
  let cb: i32 = (centerPx >> 16) & 255;
  if (cr < 80 || cr > 180 || cg < 80 || cg > 180 || cb < 80 || cb > 180) return 22;

  let instLenBox: usize = stdAlloc(4);
  let instBufPtr: usize = gfxVulkanSerializeCmdBuf(devInst, encInst, instLenBox);
  if (instBufPtr == 0) return 23;
  if (load<i32>(instBufPtr) != GFX1_MAGIC) return 24;
  let instBytes: i32 = load<i32>(instLenBox);
  if (instBytes < 64) return 25;
  // Trailing TEX1 block for 1 2x2 RGBA8 texture is 8 + 20 + 16 = 44 bytes.
  let tex1Ptr: usize = instBufPtr + ((instBytes - 44) as usize);
  if (load<i32>(tex1Ptr) != TEX1_MAGIC) return 26;
  if (load<i32>(tex1Ptr + 4) != 1) return 27;
  if (load<i32>(tex1Ptr + 20) != (GFX_FMT_RGBA8 | GFX_TEX_FILTER_LINEAR)) return 28;

  // 5. Render-to-Texture + Mipmap + MSAA 4x Test
  let devRt: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 64, 64);
  if (devRt == 0) return 29;
  let rtTex: i32 = gfxCreateTexture(
    devRt,
    32,
    32,
    GFX_FMT_RGBA8 | GFX_TEX_RENDER_TARGET | GFX_TEX_FILTER_LINEAR | GFX_TEX_MIPMAP
  );
  if (rtTex <= 0) return 30;
  let pipeRt: i32 = gfxCreatePipeline(
    devRt,
    GFX_TOPO_TRIANGLES,
    GFX_BLEND_NONE,
    GFX_CULL_NONE,
    GFX_DEPTH_TEST | GFX_MSAA_4X
  );
  let vbufRt: i32 = gfxCreateBuffer(devRt, GFX_BUF_VERTEX, 9 * GFX_VERTEX_STRIDE);
  let ubufRt: i32 = gfxCreateBuffer(devRt, GFX_BUF_UNIFORM, 64);
  if (pipeRt <= 0 || vbufRt <= 0 || ubufRt <= 0) return 31;

  let vpRt: usize = gfxBufferDataPtr(devRt, vbufRt);
  let upRt: usize = gfxBufferDataPtr(devRt, ubufRt);
  mat4Identity(upRt);

  let p08n: f32 = -0.8 as f32;
  let p08p: f32 = 0.8 as f32;
  let p075n: f32 = -0.75 as f32;
  let p075p: f32 = 0.75 as f32;
  let c01: f32 = 0.1 as f32;
  let c02: f32 = 0.2 as f32;
  let c04: f32 = 0.4 as f32;
  // Triangle rendered into 32x32 offscreen RT
  gfxWriteVertex(vpRt, 0, p08n, p08n, z0, z0, z0, z0, one, c02, c01, one, z0, z0);
  gfxWriteVertex(vpRt, 1, p08p, p08n, z0, z0, z0, z0, c01, one, c02, one, one, z0);
  gfxWriteVertex(vpRt, 2, z0,   p08p, z0, z0, z0, z0, c02, c04, one, one, halfPos, one);
  // Textured quad on main framebuffer sampling rtTex
  gfxWriteVertex(vpRt, 3, p075n, p075p, z0, z0, z0, z0, one, one, one, one, z0,  z0);
  gfxWriteVertex(vpRt, 4, p075p, p075p, z0, z0, z0, z0, one, one, one, one, one, z0);
  gfxWriteVertex(vpRt, 5, p075p, p075n, z0, z0, z0, z0, one, one, one, one, one, one);
  gfxWriteVertex(vpRt, 6, p075n, p075p, z0, z0, z0, z0, one, one, one, one, z0,  z0);
  gfxWriteVertex(vpRt, 7, p075p, p075n, z0, z0, z0, z0, one, one, one, one, one, one);
  gfxWriteVertex(vpRt, 8, p075n, p075n, z0, z0, z0, z0, one, one, one, one, z0,  one);

  let rtBg: i32 = packRgba8Bytes(10, 20, 30, 255);
  let encRt: usize = gfxCreateEncoder(32);
  gfxCmdSetRenderTarget(encRt, rtTex);
  gfxCmdBeginPass(encRt, rtBg, one, 0);
  gfxCmdSetPipeline(encRt, pipeRt);
  gfxCmdSetUniform(encRt, ubufRt, 0, 64);
  gfxCmdSetVertexBuffer(encRt, vbufRt, 0);
  gfxCmdSetTexture(encRt, 0);
  gfxCmdDraw(encRt, 3, 0);
  gfxCmdEndPass(encRt);

  gfxCmdSetRenderTarget(encRt, 0);
  gfxCmdBeginPass(encRt, bg, one, 0);
  gfxCmdSetPipeline(encRt, pipeRt);
  gfxCmdSetUniform(encRt, ubufRt, 0, 64);
  gfxCmdSetVertexBuffer(encRt, vbufRt, 0);
  gfxCmdSetTexture(encRt, rtTex);
  gfxCmdDraw(encRt, 6, 3);
  gfxCmdEndPass(encRt);

  gfxSoftSubmit(devRt, encRt);

  let rtData: usize = gfxTextureDataPtr(devRt, rtTex);
  if (rtData == 0) return 32;
  let nonBgRtTex: i32 = 0;
  for (let ri: i32 = 0; ri < 32 * 32; ri += 1) {
    if (load<i32>(rtData + ((ri * 4) as usize)) != rtBg) {
      nonBgRtTex += 1;
    }
  }
  if (nonBgRtTex < 100) return 33;

  let nonBgMainRt: i32 = gfxSoftCountNonBgPixels(devRt, bg);
  if (nonBgMainRt < 1000) return 34;
  let rtCenterPx: i32 = gfxSoftGetPixel(devRt, 32, 32);
  if (rtCenterPx == bg || rtCenterPx == rtBg) return 35;

  if (gfxVulkanWriteCmdBuf(devRt, encRt, "dist/tmp_gfx_rt.gfxcmd" as usize, 22) != 0) return 36;

  return 0;
}

export fn main(): i32 {
  return runGfx2d3dTest();
}
