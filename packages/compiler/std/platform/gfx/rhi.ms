// SPDX-License-Identifier: AGPL-3.0-or-later
// Render Hardware Interface (RHI): Device, Buffers, Pipelines, & Command Encoder.

import { stdAlloc } from "../../alloc/arena";

export const GFX_BACKEND_SOFT: i32 = 0;
export const GFX_BACKEND_VULKAN: i32 = 1;
export const GFX_BACKEND_WEBGPU: i32 = 2;
export const GFX_BACKEND_VIRTIO_GPU: i32 = 3;

export const GFX_BUF_VERTEX: i32 = 1;
export const GFX_BUF_INDEX: i32 = 2;
export const GFX_BUF_UNIFORM: i32 = 4;
export const GFX_BUF_STORAGE: i32 = 8;
export const GFX_BUF_EXTERNAL: i32 = 16;

export const GFX_FMT_RGBA8: i32 = 1;
export const GFX_FMT_BGRA8: i32 = 2;
export const GFX_FMT_ALPHA8: i32 = 3;
export const GFX_FMT_DEPTH32F: i32 = 4;
export const GFX_FMT_R32U: i32 = 5;
export const GFX_TEX_EXTERNAL: i32 = 16;
export const GFX_TEX_FILTER_LINEAR: i32 = 32;
export const GFX_TEX_RENDER_TARGET: i32 = 64;
export const GFX_TEX_MIPMAP: i32 = 128;

export const GFX_TEX_SLOT_ALBEDO: i32 = 0;
export const GFX_TEX_SLOT_NORMAL: i32 = 1;
export const GFX_TEX_SLOT_METALLIC_ROUGH: i32 = 2;
export const GFX_TEX_SLOT_SHADOW: i32 = 3;
export const GFX_TEX_SLOT_ENV: i32 = 4;

export const GFX_TOPO_TRIANGLES: i32 = 0;
export const GFX_TOPO_LINES: i32 = 1;

export const GFX_BLEND_NONE: i32 = 0;
export const GFX_BLEND_ALPHA: i32 = 1;

export const GFX_CULL_NONE: i32 = 0;
export const GFX_CULL_BACK: i32 = 1;

export const GFX_DEPTH_TEST: i32 = 1;
export const GFX_MSAA_4X: i32 = 2;

export const GFX_CMD_BEGIN_PASS: i32 = 1;
export const GFX_CMD_SET_PIPELINE: i32 = 2;
export const GFX_CMD_SET_VBUF: i32 = 3;
export const GFX_CMD_SET_IBUF: i32 = 4;
export const GFX_CMD_SET_UNIFORM: i32 = 5;
export const GFX_CMD_DRAW: i32 = 6;
export const GFX_CMD_DRAW_INDEXED: i32 = 7;
export const GFX_CMD_END_PASS: i32 = 8;
export const GFX_CMD_SET_TEXTURE: i32 = 9;
export const GFX_CMD_DRAW_INSTANCED: i32 = 10;
export const GFX_CMD_DRAW_INDEXED_INSTANCED: i32 = 11;
export const GFX_CMD_SET_RENDER_TARGET: i32 = 12;
export const GFX_CMD_SET_TEXTURE_SLOT: i32 = 13;
export const GFX_CMD_SET_VIEWPORT: i32 = 14;
export const GFX_CMD_SET_SHADER: i32 = 15;

// 12 x f32: pos(0..2), normal(3..5), color(6..9), uv(10..11)
export const GFX_VERTEX_STRIDE: i32 = 48;

// Standard 256-byte PBR UBO stride (64 x f32):
//   0..15  MVP mat4
//   16..31 Model mat4
//   32..47 LightViewProj mat4
//   48..51 camPos.xyz, time
//   52..55 lightDir.xyz, ambient
//   56..59 metallic, roughness, xrayFactor, flags
//   60     entityId (f32 or bitcast u32)
export const GFX_UBO_PBR_STRIDE: i32 = 256;

export struct GfxShader {
  id: i32;
  vertPtr: usize;
  vertLen: i32;
  fragPtr: usize;
  fragLen: i32;
}

export struct GfxBuffer {
  id: i32;
  usage: i32;
  size: i32;
  dataPtr: usize;
}

export struct GfxTexture {
  id: i32;
  width: i32;
  height: i32;
  format: i32;
  dataPtr: usize;
}

export struct GfxPipeline {
  id: i32;
  topology: i32;
  blend: i32;
  cull: i32;
  depthTest: i32;
}

export struct GfxDevice {
  backend: i32;
  width: i32;
  height: i32;
  colorPtr: usize;
  depthPtr: usize;
  bufListPtr: usize;
  bufCount: i32;
  bufCap: i32;
  pipeListPtr: usize;
  pipeCount: i32;
  pipeCap: i32;
  texListPtr: usize;
  texCount: i32;
  texCap: i32;
  shaderListPtr: usize;
  shaderCount: i32;
  shaderCap: i32;
}

// Each command slot is 24 bytes (6 x i32: op, arg0, arg1, arg2, arg3, arg4).
export struct GfxEncoder {
  cmdPtr: usize;
  cmdCount: i32;
  cmdCap: i32;
}

export function gfxCreateDevice(backend: i32, width: i32, height: i32): usize {
  let w: i32 = width if width > 0 else 1;
  let h: i32 = height if height > 0 else 1;
  let devPtr: usize = stdAlloc(sizeof(GfxDevice));
  let dev: GfxDevice = (devPtr as GfxDevice);
  dev.backend = backend;
  dev.width = w;
  dev.height = h;
  let pixelBytes: i32 = w * h * 4;
  dev.colorPtr = stdAlloc(pixelBytes);
  dev.depthPtr = stdAlloc(pixelBytes);

  let initBufCap: i32 = 64;
  dev.bufCap = initBufCap;
  dev.bufCount = 0;
  dev.bufListPtr = stdAlloc(initBufCap * (sizeof(GfxBuffer) as i32));

  let initPipeCap: i32 = 32;
  dev.pipeCap = initPipeCap;
  dev.pipeCount = 0;
  dev.pipeListPtr = stdAlloc(initPipeCap * (sizeof(GfxPipeline) as i32));

  dev.texCap = 32;
  dev.texCount = 0;
  dev.texListPtr = stdAlloc(32 * (sizeof(GfxTexture) as i32));

  dev.shaderCap = 16;
  dev.shaderCount = 0;
  dev.shaderListPtr = stdAlloc(16 * (sizeof(GfxShader) as i32));
  return devPtr;
}

export function gfxDeviceGetBuffer(devPtr: usize, bufId: i32): usize {
  if (devPtr == 0 || bufId <= 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  if (bufId > dev.bufCount) return 0;
  let stride: i32 = sizeof(GfxBuffer) as i32;
  return dev.bufListPtr + (((bufId - 1) * stride) as usize);
}

export function gfxDeviceGetPipeline(devPtr: usize, pipeId: i32): usize {
  if (devPtr == 0 || pipeId <= 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  if (pipeId > dev.pipeCount) return 0;
  let stride: i32 = sizeof(GfxPipeline) as i32;
  return dev.pipeListPtr + (((pipeId - 1) * stride) as usize);
}

export function gfxDeviceGetTexture(devPtr: usize, texId: i32): usize {
  if (devPtr == 0 || texId <= 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  if (texId > dev.texCount) return 0;
  let stride: i32 = sizeof(GfxTexture) as i32;
  return dev.texListPtr + (((texId - 1) * stride) as usize);
}

export function gfxDeviceGetShader(devPtr: usize, shaderId: i32): usize {
  if (devPtr == 0 || shaderId <= 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  if (shaderId > dev.shaderCount) return 0;
  let stride: i32 = sizeof(GfxShader) as i32;
  return dev.shaderListPtr + (((shaderId - 1) * stride) as usize);
}

export function gfxCreateShader(
  devPtr: usize,
  vertPtr: usize,
  vertLen: i32,
  fragPtr: usize,
  fragLen: i32
): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let stride: i32 = sizeof(GfxShader) as i32;
  if (dev.shaderCount >= dev.shaderCap) {
    let newCap: i32 = dev.shaderCap * 2 if dev.shaderCap > 0 else 16;
    let newList: usize = stdAlloc(newCap * stride);
    let copyBytes: i32 = dev.shaderCount * stride;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newList + off, load<u8>(dev.shaderListPtr + off));
    }
    dev.shaderListPtr = newList;
    dev.shaderCap = newCap;
  }
  let idx: i32 = dev.shaderCount;
  let id: i32 = idx + 1;
  dev.shaderCount = id;
  let entryPtr: usize = dev.shaderListPtr + ((idx * stride) as usize);
  let sh: GfxShader = (entryPtr as GfxShader);
  sh.id = id;
  sh.vertPtr = vertPtr;
  sh.vertLen = vertLen if vertLen > 0 else 0;
  sh.fragPtr = fragPtr;
  sh.fragLen = fragLen if fragLen > 0 else 0;
  return id;
}

export function gfxCreateBuffer(devPtr: usize, usage: i32, byteSize: i32): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let stride: i32 = sizeof(GfxBuffer) as i32;
  if (dev.bufCount >= dev.bufCap) {
    let newCap: i32 = dev.bufCap * 2 if dev.bufCap > 0 else 64;
    let newList: usize = stdAlloc(newCap * stride);
    let copyBytes: i32 = dev.bufCount * stride;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newList + off, load<u8>(dev.bufListPtr + off));
    }
    dev.bufListPtr = newList;
    dev.bufCap = newCap;
  }

  let idx: i32 = dev.bufCount;
  let id: i32 = idx + 1;
  dev.bufCount = id;
  let sz: i32 = byteSize if byteSize > 0 else 4;
  let entryPtr: usize = dev.bufListPtr + ((idx * stride) as usize);
  let buf: GfxBuffer = (entryPtr as GfxBuffer);
  buf.id = id;
  buf.usage = usage;
  buf.size = byteSize;
  buf.dataPtr = stdAlloc(sz);
  return id;
}

export function gfxWriteBuffer(devPtr: usize, bufId: i32, dstOffset: i32, srcPtr: usize, byteLen: i32): void {
  if (devPtr == 0 || srcPtr == 0 || dstOffset < 0 || byteLen <= 0) return;
  let bufPtr: usize = gfxDeviceGetBuffer(devPtr, bufId);
  if (bufPtr == 0) return;
  let buf: GfxBuffer = (bufPtr as GfxBuffer);
  if (buf.dataPtr == 0 || dstOffset + byteLen > buf.size) return;
  let dst: usize = buf.dataPtr + (dstOffset as usize);
  for (let i: i32 = 0; i < byteLen; i += 1) {
    let off: usize = i as usize;
    store<u8>(dst + off, load<u8>(srcPtr + off));
  }
}

export function gfxBufferDataPtr(devPtr: usize, bufId: i32): usize {
  let bufPtr: usize = gfxDeviceGetBuffer(devPtr, bufId);
  if (bufPtr == 0) return 0;
  let buf: GfxBuffer = (bufPtr as GfxBuffer);
  return buf.dataPtr;
}

export function gfxImportExternalBuffer(devPtr: usize, usage: i32, dataPtr: usize, byteSize: i32): i32 {
  if (devPtr == 0 || dataPtr == 0 || byteSize <= 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let stride: i32 = sizeof(GfxBuffer) as i32;
  if (dev.bufCount >= dev.bufCap) {
    let newCap: i32 = dev.bufCap * 2 if dev.bufCap > 0 else 64;
    let newList: usize = stdAlloc(newCap * stride);
    let copyBytes: i32 = dev.bufCount * stride;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newList + off, load<u8>(dev.bufListPtr + off));
    }
    dev.bufListPtr = newList;
    dev.bufCap = newCap;
  }

  let idx: i32 = dev.bufCount;
  let id: i32 = idx + 1;
  dev.bufCount = id;
  let entryPtr: usize = dev.bufListPtr + ((idx * stride) as usize);
  let buf: GfxBuffer = (entryPtr as GfxBuffer);
  buf.id = id;
  buf.usage = usage | GFX_BUF_EXTERNAL;
  buf.size = byteSize;
  buf.dataPtr = dataPtr;
  return id;
}

export function gfxBindColorTarget(devPtr: usize, colorPtr: usize, width: i32, height: i32): i32 {
  if (devPtr == 0 || colorPtr == 0 || width <= 0 || height <= 0) return -1;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let oldPixels: i32 = dev.width * dev.height;
  let newPixels: i32 = width * height;
  if (newPixels > oldPixels || dev.depthPtr == 0) {
    dev.depthPtr = stdAlloc(newPixels * 4);
  }
  dev.colorPtr = colorPtr;
  dev.width = width;
  dev.height = height;
  return 0;
}

export function gfxCreatePipeline(
  devPtr: usize,
  topology: i32,
  blend: i32,
  cull: i32,
  depthTest: i32
): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let stride: i32 = sizeof(GfxPipeline) as i32;
  if (dev.pipeCount >= dev.pipeCap) {
    let newCap: i32 = dev.pipeCap * 2 if dev.pipeCap > 0 else 32;
    let newList: usize = stdAlloc(newCap * stride);
    let copyBytes: i32 = dev.pipeCount * stride;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newList + off, load<u8>(dev.pipeListPtr + off));
    }
    dev.pipeListPtr = newList;
    dev.pipeCap = newCap;
  }

  let idx: i32 = dev.pipeCount;
  let id: i32 = idx + 1;
  dev.pipeCount = id;
  let entryPtr: usize = dev.pipeListPtr + ((idx * stride) as usize);
  let pipe: GfxPipeline = (entryPtr as GfxPipeline);
  pipe.id = id;
  pipe.topology = topology;
  pipe.blend = blend;
  pipe.cull = cull;
  pipe.depthTest = depthTest;
  return id;
}

function texBytesPerPixel(format: i32): i32 {
  return 1 if (format & 15) == GFX_FMT_ALPHA8 else 4;
}

function allocTexEntry(dev: GfxDevice): usize {
  let stride: i32 = sizeof(GfxTexture) as i32;
  if (dev.texCount >= dev.texCap) {
    let newCap: i32 = dev.texCap * 2 if dev.texCap > 0 else 32;
    let newList: usize = stdAlloc(newCap * stride);
    let copyBytes: i32 = dev.texCount * stride;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newList + off, load<u8>(dev.texListPtr + off));
    }
    dev.texListPtr = newList;
    dev.texCap = newCap;
  }
  let idx: i32 = dev.texCount;
  let id: i32 = idx + 1;
  dev.texCount = id;
  let entryPtr: usize = dev.texListPtr + ((idx * stride) as usize);
  let tex: GfxTexture = (entryPtr as GfxTexture);
  tex.id = id;
  return entryPtr;
}

export function gfxCreateTexture(devPtr: usize, width: i32, height: i32, format: i32): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let w: i32 = width if width > 0 else 1;
  let h: i32 = height if height > 0 else 1;
  let entryPtr: usize = allocTexEntry(dev);
  let tex: GfxTexture = (entryPtr as GfxTexture);
  let bpp: i32 = texBytesPerPixel(format);
  tex.width = w;
  tex.height = h;
  tex.format = format;
  tex.dataPtr = stdAlloc(w * h * bpp);
  return tex.id;
}

export function gfxImportExternalTexture(
  devPtr: usize,
  width: i32,
  height: i32,
  format: i32,
  dataPtr: usize
): i32 {
  if (devPtr == 0 || dataPtr == 0 || width <= 0 || height <= 0) return 0;
  let dev: GfxDevice = (devPtr as GfxDevice);
  let entryPtr: usize = allocTexEntry(dev);
  let tex: GfxTexture = (entryPtr as GfxTexture);
  tex.width = width;
  tex.height = height;
  tex.format = format | GFX_TEX_EXTERNAL;
  tex.dataPtr = dataPtr;
  return tex.id;
}

export function gfxWriteTexture(devPtr: usize, texId: i32, srcPtr: usize, byteLen: i32): void {
  if (devPtr == 0 || srcPtr == 0 || byteLen <= 0) return;
  let texPtr: usize = gfxDeviceGetTexture(devPtr, texId);
  if (texPtr == 0) return;
  let tex: GfxTexture = (texPtr as GfxTexture);
  if (tex.dataPtr == 0) return;
  let maxBytes: i32 = tex.width * tex.height * texBytesPerPixel(tex.format);
  let n: i32 = byteLen if byteLen <= maxBytes else maxBytes;
  for (let i: i32 = 0; i < n; i += 1) {
    let off: usize = i as usize;
    store<u8>(tex.dataPtr + off, load<u8>(srcPtr + off));
  }
}

export function gfxTextureDataPtr(devPtr: usize, texId: i32): usize {
  let texPtr: usize = gfxDeviceGetTexture(devPtr, texId);
  if (texPtr == 0) return 0;
  let tex: GfxTexture = (texPtr as GfxTexture);
  return tex.dataPtr;
}

export function gfxCreateEncoder(maxCmds: i32): usize {
  let cap: i32 = maxCmds if maxCmds > 0 else 64;
  let encPtr: usize = stdAlloc(sizeof(GfxEncoder));
  let enc: GfxEncoder = (encPtr as GfxEncoder);
  enc.cmdCap = cap;
  enc.cmdCount = 0;
  enc.cmdPtr = stdAlloc(cap * 24);
  return encPtr;
}

export function gfxEncoderReset(encPtr: usize): void {
  if (encPtr == 0) return;
  let enc: GfxEncoder = (encPtr as GfxEncoder);
  enc.cmdCount = 0;
}

function allocCmdSlot(encPtr: usize): usize {
  if (encPtr == 0) return 0;
  let enc: GfxEncoder = (encPtr as GfxEncoder);
  if (enc.cmdCount >= enc.cmdCap) {
    let newCap: i32 = enc.cmdCap * 2 if enc.cmdCap > 0 else 64;
    let newCmdPtr: usize = stdAlloc(newCap * 24);
    let copyBytes: i32 = enc.cmdCount * 24;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newCmdPtr + off, load<u8>(enc.cmdPtr + off));
    }
    enc.cmdPtr = newCmdPtr;
    enc.cmdCap = newCap;
  }
  let slot: usize = enc.cmdPtr + ((enc.cmdCount * 24) as usize);
  enc.cmdCount += 1;
  return slot;
}

function emitCmd(encPtr: usize, op: i32, a0: i32, a1: i32, a2: i32, a3: i32, a4: i32): usize {
  let slot: usize = allocCmdSlot(encPtr);
  if (slot == 0) return 0;
  store<i32>(slot, op);
  store<i32>(slot + 4, a0);
  store<i32>(slot + 8, a1);
  store<i32>(slot + 12, a2);
  store<i32>(slot + 16, a3);
  store<i32>(slot + 20, a4);
  return slot;
}

export function gfxCmdBeginPass(encPtr: usize, clearRgba8: i32, clearDepth: f32, flags: i32): void {
  let slot: usize = emitCmd(encPtr, GFX_CMD_BEGIN_PASS, clearRgba8, 0, flags, 0, 0);
  if (slot != 0) {
    store<f32>(slot + 8, clearDepth);
  }
}

export function gfxCmdSetPipeline(encPtr: usize, pipeId: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_PIPELINE, pipeId, 0, 0, 0, 0);
}

export function gfxCmdSetVertexBuffer(encPtr: usize, bufId: i32, offsetBytes: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_VBUF, bufId, offsetBytes, 0, 0, 0);
}

export function gfxCmdSetIndexBuffer(encPtr: usize, bufId: i32, offsetBytes: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_IBUF, bufId, offsetBytes, 0, 0, 0);
}

export function gfxCmdSetUniform(encPtr: usize, bufId: i32, offsetBytes: i32, byteLen: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_UNIFORM, bufId, offsetBytes, byteLen, 0, 0);
}

export function gfxCmdSetTexture(encPtr: usize, texId: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_TEXTURE, texId, 0, 0, 0, 0);
}

export function gfxCmdSetRenderTarget(encPtr: usize, texId: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_RENDER_TARGET, texId, 0, 0, 0, 0);
}

export function gfxCmdSetTextureSlot(encPtr: usize, slot: i32, texId: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_TEXTURE_SLOT, slot, texId, 0, 0, 0);
}

export function gfxCmdSetViewport(encPtr: usize, x: i32, y: i32, w: i32, h: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_VIEWPORT, x, y, w, h, 0);
}

export function gfxCmdSetShader(encPtr: usize, shaderId: i32): void {
  emitCmd(encPtr, GFX_CMD_SET_SHADER, shaderId, 0, 0, 0, 0);
}

export function gfxCmdDraw(encPtr: usize, vertexCount: i32, firstVertex: i32): void {
  emitCmd(encPtr, GFX_CMD_DRAW, vertexCount, firstVertex, 0, 0, 0);
}

export function gfxCmdDrawIndexed(
  encPtr: usize,
  indexCount: i32,
  firstIndex: i32,
  vertexOffset: i32
): void {
  emitCmd(encPtr, GFX_CMD_DRAW_INDEXED, indexCount, firstIndex, vertexOffset, 0, 0);
}

export function gfxCmdDrawInstanced(
  encPtr: usize,
  vertexCount: i32,
  instanceCount: i32,
  firstVertex: i32,
  firstInstance: i32
): void {
  emitCmd(encPtr, GFX_CMD_DRAW_INSTANCED, vertexCount, instanceCount, firstVertex, firstInstance, 0);
}

export function gfxCmdDrawIndexedInstanced(
  encPtr: usize,
  indexCount: i32,
  instanceCount: i32,
  firstIndex: i32,
  firstInstance: i32
): void {
  emitCmd(encPtr, GFX_CMD_DRAW_INDEXED_INSTANCED, indexCount, instanceCount, firstIndex, firstInstance, 0);
}

export function gfxCmdEndPass(encPtr: usize): void {
  emitCmd(encPtr, GFX_CMD_END_PASS, 0, 0, 0, 0, 0);
}

export function gfxWriteVertex(
  bufPtr: usize,
  vertIndex: i32,
  px: f32,
  py: f32,
  pz: f32,
  nx: f32,
  ny: f32,
  nz: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32,
  u: f32,
  v: f32
): void {
  if (bufPtr == 0 || vertIndex < 0) return;
  let vp: usize = bufPtr + ((vertIndex * GFX_VERTEX_STRIDE) as usize);
  store<f32>(vp, px);
  store<f32>(vp + 4, py);
  store<f32>(vp + 8, pz);
  store<f32>(vp + 12, nx);
  store<f32>(vp + 16, ny);
  store<f32>(vp + 20, nz);
  store<f32>(vp + 24, r);
  store<f32>(vp + 28, g);
  store<f32>(vp + 32, b);
  store<f32>(vp + 36, a);
  store<f32>(vp + 40, u);
  store<f32>(vp + 44, v);
}
