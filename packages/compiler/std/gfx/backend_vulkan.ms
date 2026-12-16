// SPDX-License-Identifier: AGPL-3.0-or-later
// Vulkan GFX1 Binary Command Buffer Serializer for ModelScript RHI.
import {
  GfxBuffer,
  GfxDevice,
  gfxDeviceGetBuffer,
  gfxDeviceGetPipeline,
  gfxDeviceGetShader,
  gfxDeviceGetTexture,
  GfxEncoder,
  GfxPipeline,
  GfxShader,
  GfxTexture,
} from "./rhi";
import { stdAlloc } from "../alloc/arena";
import { host_write_file } from "../../stage0/arena";

export const GFX1_MAGIC: i32 = 0x31584647; // "GFX1" little-endian
export const TEX1_MAGIC: i32 = 0x31584554; // "TEX1" little-endian
export const SHD1_MAGIC: i32 = 0x31444853; // "SHD1" little-endian

@unsafe
function writeU32(dst: usize, v: i32): void {
  store<i32>(dst, v);
}

@unsafe
function copyBytes(dst: usize, src: usize, n: i32): void {
  let i: i32 = 0;
  while (i + 4 <= n) {
    store<i32>(dst + (i as usize), load<i32>(src + (i as usize)));
    i += 4;
  }
  while (i < n) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
    i += 1;
  }
}

@unsafe
export function gfxVulkanSerializeCmdBuf(devPtr: usize, encPtr: usize, outLenPtr: usize): usize {
  if (devPtr == 0 || encPtr == 0) {
    if (outLenPtr != 0) store<i32>(outLenPtr, 0);
    return 0;
  }
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  let enc: GfxEncoder = changetype<GfxEncoder>(encPtr);

  let bufCount: i32 = dev.bufCount > 0 ? dev.bufCount : 0;
  let pipeCount: i32 = dev.pipeCount > 0 ? dev.pipeCount : 0;
  let cmdCount: i32 = enc.cmdCount > 0 ? enc.cmdCount : 0;
  let texCount: i32 = dev.texCount > 0 ? dev.texCount : 0;
  let shaderCount: i32 = dev.shaderCount > 0 ? dev.shaderCount : 0;
  if (dev.bufListPtr == 0) bufCount = 0;
  if (dev.pipeListPtr == 0) pipeCount = 0;
  if (enc.cmdPtr == 0) cmdCount = 0;
  if (dev.texListPtr == 0) texCount = 0;
  if (dev.shaderListPtr == 0) shaderCount = 0;

  let totalBytes: i32 = 16;
  for (let i: i32 = 0; i < bufCount; i++) {
    let bPtr: usize = gfxDeviceGetBuffer(devPtr, i + 1);
    let bLen: i32 = 0;
    if (bPtr != 0) {
      let buf: GfxBuffer = changetype<GfxBuffer>(bPtr);
      bLen = buf.size > 0 ? buf.size : 0;
    }
    totalBytes += 12 + bLen;
  }
  totalBytes += 4 + pipeCount * 20;
  totalBytes += 4 + cmdCount * 24;
  if (texCount > 0) {
    totalBytes += 8;
    for (let i: i32 = 0; i < texCount; i++) {
      let tPtr: usize = gfxDeviceGetTexture(devPtr, i + 1);
      let tLen: i32 = 0;
      if (tPtr != 0) {
        let tex: GfxTexture = changetype<GfxTexture>(tPtr);
        let bpp: i32 = (tex.format & 15) == 3 ? 1 : 4;
        let tw: i32 = tex.width > 0 ? tex.width : 0;
        let th: i32 = tex.height > 0 ? tex.height : 0;
        tLen = tw * th * bpp;
      }
      totalBytes += 20 + tLen;
    }
  }
  if (shaderCount > 0) {
    totalBytes += 8;
    for (let i: i32 = 0; i < shaderCount; i++) {
      let sPtr: usize = gfxDeviceGetShader(devPtr, i + 1);
      let vLen: i32 = 0;
      let fLen: i32 = 0;
      if (sPtr != 0) {
        let sh: GfxShader = changetype<GfxShader>(sPtr);
        vLen = sh.vertLen > 0 && sh.vertPtr != 0 ? sh.vertLen : 0;
        fLen = sh.fragLen > 0 && sh.fragPtr != 0 ? sh.fragLen : 0;
      }
      totalBytes += 12 + vLen + fLen;
    }
  }

  let out: usize = stdAlloc(totalBytes);
  if (out == 0) {
    if (outLenPtr != 0) store<i32>(outLenPtr, 0);
    return 0;
  }

  // Header (16 bytes): magic, width, height, bufferCount
  writeU32(out, GFX1_MAGIC);
  writeU32(out + 4, dev.width);
  writeU32(out + 8, dev.height);
  writeU32(out + 12, bufCount);

  let cur: usize = out + 16;

  // Buffers: id, usage, byteLen, raw bytes
  for (let i: i32 = 0; i < bufCount; i++) {
    let bPtr: usize = gfxDeviceGetBuffer(devPtr, i + 1);
    if (bPtr != 0) {
      let buf: GfxBuffer = changetype<GfxBuffer>(bPtr);
      let bLen: i32 = buf.size > 0 ? buf.size : 0;
      writeU32(cur, buf.id);
      writeU32(cur + 4, buf.usage);
      writeU32(cur + 8, bLen);
      cur += 12;
      if (bLen > 0 && buf.dataPtr != 0) {
        copyBytes(cur, buf.dataPtr, bLen);
      }
      cur += bLen as usize;
    } else {
      writeU32(cur, 0);
      writeU32(cur + 4, 0);
      writeU32(cur + 8, 0);
      cur += 12;
    }
  }

  // Pipelines: pipelineCount, then { id, topology, blend, cull, depthTest }
  writeU32(cur, pipeCount);
  cur += 4;
  for (let i: i32 = 0; i < pipeCount; i++) {
    let pPtr: usize = gfxDeviceGetPipeline(devPtr, i + 1);
    if (pPtr != 0) {
      let pipe: GfxPipeline = changetype<GfxPipeline>(pPtr);
      writeU32(cur, pipe.id);
      writeU32(cur + 4, pipe.topology);
      writeU32(cur + 8, pipe.blend);
      writeU32(cur + 12, pipe.cull);
      writeU32(cur + 16, pipe.depthTest);
    } else {
      writeU32(cur, 0);
      writeU32(cur + 4, 0);
      writeU32(cur + 8, 0);
      writeU32(cur + 12, 0);
      writeU32(cur + 16, 0);
    }
    cur += 20;
  }

  // Commands: cmdCount, then 24-byte commands { op, arg0, arg1, arg2, arg3, arg4 }
  writeU32(cur, cmdCount);
  cur += 4;
  for (let i: i32 = 0; i < cmdCount; i++) {
    let srcCmd: usize = enc.cmdPtr + ((i * 24) as usize);
    writeU32(cur, load<i32>(srcCmd));
    writeU32(cur + 4, load<i32>(srcCmd + 4));
    writeU32(cur + 8, load<i32>(srcCmd + 8));
    writeU32(cur + 12, load<i32>(srcCmd + 12));
    writeU32(cur + 16, load<i32>(srcCmd + 16));
    writeU32(cur + 20, load<i32>(srcCmd + 20));
    cur += 24;
  }

  // Optional trailing TEX1 block: magic, texCount, then { id, width, height, format, byteLen, raw bytes }
  if (texCount > 0) {
    writeU32(cur, TEX1_MAGIC);
    writeU32(cur + 4, texCount);
    cur += 8;
    for (let i: i32 = 0; i < texCount; i++) {
      let tPtr: usize = gfxDeviceGetTexture(devPtr, i + 1);
      if (tPtr != 0) {
        let tex: GfxTexture = changetype<GfxTexture>(tPtr);
        let bpp: i32 = (tex.format & 15) == 3 ? 1 : 4;
        let tw: i32 = tex.width > 0 ? tex.width : 0;
        let th: i32 = tex.height > 0 ? tex.height : 0;
        let tLen: i32 = tw * th * bpp;
        writeU32(cur, tex.id);
        writeU32(cur + 4, tw);
        writeU32(cur + 8, th);
        writeU32(cur + 12, tex.format);
        writeU32(cur + 16, tLen);
        cur += 20;
        if (tLen > 0 && tex.dataPtr != 0) {
          copyBytes(cur, tex.dataPtr, tLen);
        }
        cur += tLen as usize;
      } else {
        writeU32(cur, 0);
        writeU32(cur + 4, 0);
        writeU32(cur + 8, 0);
        writeU32(cur + 12, 0);
        writeU32(cur + 16, 0);
        cur += 20;
      }
    }
  }

  // Optional trailing SHD1 block: magic, shaderCount, then { id, vertLen, fragLen, vertBytes, fragBytes }
  if (shaderCount > 0) {
    writeU32(cur, SHD1_MAGIC);
    writeU32(cur + 4, shaderCount);
    cur += 8;
    for (let i: i32 = 0; i < shaderCount; i++) {
      let sPtr: usize = gfxDeviceGetShader(devPtr, i + 1);
      if (sPtr != 0) {
        let sh: GfxShader = changetype<GfxShader>(sPtr);
        let vLen: i32 = sh.vertLen > 0 && sh.vertPtr != 0 ? sh.vertLen : 0;
        let fLen: i32 = sh.fragLen > 0 && sh.fragPtr != 0 ? sh.fragLen : 0;
        writeU32(cur, sh.id);
        writeU32(cur + 4, vLen);
        writeU32(cur + 8, fLen);
        cur += 12;
        if (vLen > 0) {
          copyBytes(cur, sh.vertPtr, vLen);
          cur += vLen as usize;
        }
        if (fLen > 0) {
          copyBytes(cur, sh.fragPtr, fLen);
          cur += fLen as usize;
        }
      } else {
        writeU32(cur, 0);
        writeU32(cur + 4, 0);
        writeU32(cur + 8, 0);
        cur += 12;
      }
    }
  }

  if (outLenPtr != 0) {
    store<i32>(outLenPtr, totalBytes);
  }
  return out;
}

@unsafe
export function gfxVulkanWriteCmdBuf(devPtr: usize, encPtr: usize, pathPtr: usize, pathLen: i32): i32 {
  if (devPtr == 0 || encPtr == 0 || pathPtr == 0 || pathLen <= 0) return -1;
  let lenBox: usize = stdAlloc(4);
  let bufPtr: usize = gfxVulkanSerializeCmdBuf(devPtr, encPtr, lenBox);
  if (bufPtr == 0) return -1;
  let totalLen: i32 = load<i32>(lenBox);
  return host_write_file(pathPtr, pathLen, bufPtr, totalLen);
}
