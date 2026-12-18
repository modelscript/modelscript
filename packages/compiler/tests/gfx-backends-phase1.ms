// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D Phase 1 test: software backend viewport + pick ID + GFX1+TEX1+SHD1 export.

import { stdArenaInit } from "../std/alloc/arena";
import { mat4Identity, packRgba8Bytes } from "../std/platform/gfx/math";
import {
  GFX_BACKEND_SOFT,
  GFX_BLEND_NONE,
  GFX_BUF_UNIFORM,
  GFX_BUF_VERTEX,
  GFX_CULL_NONE,
  GFX_FMT_RGBA8,
  GFX_TEX_SLOT_ALBEDO,
  GFX_TOPO_TRIANGLES,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCmdBeginPass,
  gfxCmdDraw,
  gfxCmdEndPass,
  gfxCmdSetPipeline,
  gfxCmdSetShader,
  gfxCmdSetTextureSlot,
  gfxCmdSetUniform,
  gfxCmdSetVertexBuffer,
  gfxCmdSetViewport,
  gfxCreateBuffer,
  gfxCreateDevice,
  gfxCreateEncoder,
  gfxCreatePipeline,
  gfxCreateShader,
  gfxCreateTexture,
  gfxTextureDataPtr,
  gfxWriteVertex,
} from "../std/platform/gfx/rhi";
import { gfxSoftReadPickId, gfxSoftSubmit } from "../std/platform/gfx/backend_soft";
import { gfxVulkanWriteCmdBuf } from "../std/platform/gfx/backend_vulkan";

function writeFullscreenQuad(vPtr: usize, r: f32, g: f32, b: f32): void {
  let z: f32 = 0.0f32;
  let o: f32 = 1.0f32;
  let n: f32 = -1.0f32;
  // Triangle 1
  gfxWriteVertex(vPtr, 0, n, n, z, z, z, z, r, g, b, o, z, o);
  gfxWriteVertex(vPtr, 1, o, n, z, z, z, z, r, g, b, o, o, o);
  gfxWriteVertex(vPtr, 2, o, o, z, z, z, z, r, g, b, o, o, z);
  // Triangle 2
  gfxWriteVertex(vPtr, 3, n, n, z, z, z, z, r, g, b, o, z, o);
  gfxWriteVertex(vPtr, 4, o, o, z, z, z, z, r, g, b, o, o, z);
  gfxWriteVertex(vPtr, 5, n, o, z, z, z, z, r, g, b, o, z, z);
}

export function runBackendsPhase1Test(): i32 {
  stdArenaInit(128);

  let dev: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 128, 128);
  if (dev == 0) return 1;

  let pipe: i32 = gfxCreatePipeline(dev, GFX_TOPO_TRIANGLES, GFX_BLEND_NONE, GFX_CULL_NONE, 0);
  let ubo: i32 = gfxCreateBuffer(dev, GFX_BUF_UNIFORM, 256);
  let uboPtr: usize = gfxBufferDataPtr(dev, ubo);
  mat4Identity(uboPtr);

  let vbuf: i32 = gfxCreateBuffer(dev, GFX_BUF_VERTEX, 6 * GFX_VERTEX_STRIDE);
  let vPtr: usize = gfxBufferDataPtr(dev, vbuf);

  // Pick ID = 0x123456 -> R=0x56 (86), G=0x34 (52), B=0x12 (18)
  let inv255: f32 = (1.0f32) / (255.0f32);
  let pr: f32 = (86.0f32) * inv255;
  let pg: f32 = (52.0f32) * inv255;
  let pb: f32 = (18.0f32) * inv255;
  writeFullscreenQuad(vPtr, pr, pg, pb);

  let tex: i32 = gfxCreateTexture(dev, 2, 2, GFX_FMT_RGBA8);
  let tPtr: usize = gfxTextureDataPtr(dev, tex);
  let white: i32 = packRgba8Bytes(255, 255, 255, 255);
  store<i32>(tPtr + 0, white);
  store<i32>(tPtr + 4, white);
  store<i32>(tPtr + 8, white);
  store<i32>(tPtr + 12, white);

  let vertWgsl: usize = "struct Ubo { mvp: mat4x4<f32>, }; @group(0) @binding(0) var<uniform> ubo: Ubo; struct VsIn { @location(0) pos: vec3<f32>, @location(1) color: vec4<f32>, }; struct VsOut { @builtin(position) pos: vec4<f32>, @location(0) color: vec4<f32>, }; @vertex fn main(in: VsIn) -> VsOut { var o: VsOut; o.pos = ubo.mvp * vec4<f32>(in.pos, 1.0); o.color = in.color; return o; }" as usize;
  let vertLen: i32 = 342;
  let fragWgsl: usize = "@fragment fn main(@location(0) color: vec4<f32>) -> @location(0) vec4<f32> { return color; }" as usize;
  let fragLen: i32 = 88;
  let shId: i32 = gfxCreateShader(dev, vertWgsl, vertLen, fragWgsl, fragLen);
  if (shId != 1) return 2;

  // Pass 1: viewport sub-rect [64, 32, 48, 48]
  let enc: usize = gfxCreateEncoder(32);
  gfxCmdBeginPass(enc, 0, 1.0f32, 0);
  gfxCmdSetPipeline(enc, pipe);
  gfxCmdSetShader(enc, shId);
  gfxCmdSetTextureSlot(enc, GFX_TEX_SLOT_ALBEDO, tex);
  gfxCmdSetTextureSlot(enc, 1, 999); // non-zero slot should not overwrite slot 0
  gfxCmdSetVertexBuffer(enc, vbuf, 0);
  gfxCmdSetUniform(enc, ubo, 0, 256);
  gfxCmdSetViewport(enc, 64, 32, 48, 48);
  gfxCmdDraw(enc, 6, 0);
  gfxCmdEndPass(enc);

  gfxSoftSubmit(dev, enc);

  let expectedPick: i32 = 0x123456;
  if (gfxSoftReadPickId(dev, 88, 56) != expectedPick) return 10;
  if (gfxSoftReadPickId(dev, 64, 32) != expectedPick) return 11;
  if (gfxSoftReadPickId(dev, 111, 79) != expectedPick) return 12;

  // Pixels outside viewport must still be 0
  if (gfxSoftReadPickId(dev, 16, 16) != 0) return 13;
  if (gfxSoftReadPickId(dev, 63, 56) != 0) return 14;
  if (gfxSoftReadPickId(dev, 112, 56) != 0) return 15;
  if (gfxSoftReadPickId(dev, 88, 31) != 0) return 16;
  if (gfxSoftReadPickId(dev, 88, 80) != 0) return 17;

  // Out-of-bounds checks must return 0
  if (gfxSoftReadPickId(dev, -1, 0) != 0) return 18;
  if (gfxSoftReadPickId(dev, 128, 0) != 0) return 19;
  if (gfxSoftReadPickId(dev, 0, -1) != 0) return 20;
  if (gfxSoftReadPickId(dev, 0, 128) != 0) return 21;
  if (gfxSoftReadPickId(0, 10, 10) != 0) return 22;

  // Write GFX1+TEX1+SHD1 cmdbuf for wgpu-bridge & vk-gfx verification
  if (gfxVulkanWriteCmdBuf(dev, enc, "dist/tmp_phase1_backends.gfxcmd" as usize, 31) != 0) return 23;

  // Pass 2: GFX_CMD_BEGIN_PASS must reset viewport to [0, 0, 128, 128]
  let enc2: usize = gfxCreateEncoder(32);
  gfxCmdBeginPass(enc2, 0, 1.0f32, 0);
  gfxCmdSetPipeline(enc2, pipe);
  gfxCmdSetTextureSlot(enc2, GFX_TEX_SLOT_ALBEDO, 0);
  gfxCmdSetVertexBuffer(enc2, vbuf, 0);
  gfxCmdSetUniform(enc2, ubo, 0, 256);
  gfxCmdDraw(enc2, 6, 0);
  gfxCmdEndPass(enc2);

  gfxSoftSubmit(dev, enc2);
  if (gfxSoftReadPickId(dev, 16, 16) != expectedPick) return 24;
  if (gfxSoftReadPickId(dev, 88, 56) != expectedPick) return 25;

  return 0;
}
