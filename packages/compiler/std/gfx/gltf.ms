// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal Binary glTF 2.0 (.glb) Parser producing GfxMesh buffers.

import { stdAlloc } from "../alloc/arena";
import { parseJson } from "../data/json";
import {
  MsValue,
  VAL_ARRAY,
  VAL_FLOAT,
  VAL_INT,
  VAL_OBJECT,
  valArrGet,
  valArrLen,
  valObjGet,
} from "../data/value";
import { sqrtF32 } from "../math/elementary";
import { GfxMesh } from "./gfx3d";
import {
  GFX_BUF_INDEX,
  GFX_BUF_VERTEX,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCreateBuffer,
  gfxWriteVertex,
} from "./rhi";

export const GLB_MAGIC: i32 = 0x46546C67; // "glTF"
export const GLB_VERSION: i32 = 2;
export const GLB_CHUNK_JSON: i32 = 0x4E4F534A; // "JSON"
export const GLB_CHUNK_BIN: i32 = 0x004E4942; // "BIN\0"

function readU32LE(p: usize): i32 {
  let b0: i32 = load<u8>(p) as i32;
  let b1: i32 = load<u8>(p + 1) as i32;
  let b2: i32 = load<u8>(p + 2) as i32;
  let b3: i32 = load<u8>(p + 3) as i32;
  return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
}

function readU16LE(p: usize): i32 {
  let b0: i32 = load<u8>(p) as i32;
  let b1: i32 = load<u8>(p + 1) as i32;
  return b0 | (b1 << 8);
}

function readF32LE(p: usize): f32 {
  return load<f32>(p);
}

function jsonInt(v: MsValue, fallback: i32): i32 {
  if ((v as usize) == 0) return fallback;
  if (v.tag == VAL_INT) return v.iVal as i32;
  if (v.tag == VAL_FLOAT) return v.fVal as i32;
  return fallback;
}

export fn glbValidateHeader(bufPtr: usize, byteLen: i32): i32 {
  if (bufPtr == 0 || byteLen < 12) return 0;
  let magic: i32 = readU32LE(bufPtr);
  let version: i32 = readU32LE(bufPtr + 4);
  let totalLen: i32 = readU32LE(bufPtr + 8);
  if (magic != GLB_MAGIC || version != GLB_VERSION) return 0;
  if (totalLen < 12 || totalLen > byteLen) return 0;
  if (totalLen >= 20) {
    let chunk0Len: i32 = readU32LE(bufPtr + 12);
    let chunk0Type: i32 = readU32LE(bufPtr + 16);
    if (chunk0Type != GLB_CHUNK_JSON) return 0;
    if (chunk0Len < 0 || chunk0Len > totalLen - 20) return 0;
  }
  return 1;
}

struct GlbAccessorView {
  dataPtr: usize;
  count: i32;
  stride: i32;
  componentType: i32;
  byteLen: i32;
}

function resolveAccessor(
  root: MsValue,
  binPtr: usize,
  binLen: i32,
  accIdx: i32,
  defaultElemBytes: i32,
  numComponents: i32
): GlbAccessorView {
  let outPtr: usize = stdAlloc(sizeof(GlbAccessorView));
  let out: GlbAccessorView = changetype<GlbAccessorView>(outPtr);
  out.dataPtr = 0;
  out.count = 0;
  out.stride = 0;
  out.componentType = 0;
  out.byteLen = 0;
  if (accIdx < 0 || binPtr == 0 || binLen <= 0) return out;

  let accessors: MsValue = valObjGet(root, "accessors" as usize, 9);
  let bufferViews: MsValue = valObjGet(root, "bufferViews" as usize, 11);
  if (accessors.tag != VAL_ARRAY || bufferViews.tag != VAL_ARRAY) return out;
  if (accIdx >= valArrLen(accessors)) return out;

  let acc: MsValue = valArrGet(accessors, accIdx);
  if (acc.tag != VAL_OBJECT) return out;

  let bvIdx: i32 = jsonInt(valObjGet(acc, "bufferView" as usize, 10), -1);
  if (bvIdx < 0 || bvIdx >= valArrLen(bufferViews)) return out;

  let bv: MsValue = valArrGet(bufferViews, bvIdx);
  if (bv.tag != VAL_OBJECT) return out;

  let count: i32 = jsonInt(valObjGet(acc, "count" as usize, 5), 0);
  let compType: i32 = jsonInt(valObjGet(acc, "componentType" as usize, 13), 0);
  let accOff: i32 = jsonInt(valObjGet(acc, "byteOffset" as usize, 10), 0);
  let bvOff: i32 = jsonInt(valObjGet(bv, "byteOffset" as usize, 10), 0);
  let bvStride: i32 = jsonInt(valObjGet(bv, "byteStride" as usize, 10), 0);
  if (count <= 0 || accOff < 0 || bvOff < 0) return out;

  let compBytes: i32 = defaultElemBytes;
  if (compType == 5120 || compType == 5121) compBytes = 1 * numComponents;
  else if (compType == 5122 || compType == 5123) compBytes = 2 * numComponents;
  else if (compType == 5125 || compType == 5126) compBytes = 4 * numComponents;

  let stride: i32 = bvStride > 0 ? bvStride : compBytes;
  let startOff: i32 = bvOff + accOff;
  if (startOff >= binLen) return out;
  let needTail: i32 = (count - 1) * stride + compBytes;
  if (needTail > binLen - startOff) return out;

  out.dataPtr = binPtr + (startOff as usize);
  out.count = count;
  out.stride = stride;
  out.componentType = compType;
  out.byteLen = compBytes;
  return out;
}

export fn glbParseFirstMesh(
  devPtr: usize,
  bufPtr: usize,
  byteLen: i32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0 || glbValidateHeader(bufPtr, byteLen) == 0) return 0;

  let totalLen: i32 = readU32LE(bufPtr + 8);
  let jsonPtr: usize = 0;
  let jsonLen: i32 = 0;
  let binPtr: usize = 0;
  let binLen: i32 = 0;

  let off: i32 = 12;
  while (off + 8 <= totalLen) {
    let chunkLen: i32 = readU32LE(bufPtr + (off as usize));
    let chunkType: i32 = readU32LE(bufPtr + ((off + 4) as usize));
    if (chunkLen < 0 || chunkLen > totalLen - off - 8) break;
    let dataPtr: usize = bufPtr + ((off + 8) as usize);
    if (chunkType == GLB_CHUNK_JSON && jsonPtr == 0) {
      jsonPtr = dataPtr;
      jsonLen = chunkLen;
    } else if (chunkType == GLB_CHUNK_BIN && binPtr == 0) {
      binPtr = dataPtr;
      binLen = chunkLen;
    }
    let alignedLen: i32 = (chunkLen + 3) & -4;
    off += 8 + alignedLen;
  }

  if (jsonPtr == 0 || jsonLen <= 0 || binPtr == 0 || binLen <= 0) return 0;

  let root: MsValue = parseJson(jsonPtr, jsonLen);
  if (root.tag != VAL_OBJECT) return 0;

  let meshes: MsValue = valObjGet(root, "meshes" as usize, 6);
  if (meshes.tag != VAL_ARRAY || valArrLen(meshes) <= 0) return 0;
  let mesh0: MsValue = valArrGet(meshes, 0);
  if (mesh0.tag != VAL_OBJECT) return 0;

  let prims: MsValue = valObjGet(mesh0, "primitives" as usize, 10);
  if (prims.tag != VAL_ARRAY || valArrLen(prims) <= 0) return 0;
  let prim0: MsValue = valArrGet(prims, 0);
  if (prim0.tag != VAL_OBJECT) return 0;

  let attrs: MsValue = valObjGet(prim0, "attributes" as usize, 10);
  if (attrs.tag != VAL_OBJECT) return 0;

  let posAccIdx: i32 = jsonInt(valObjGet(attrs, "POSITION" as usize, 8), -1);
  if (posAccIdx < 0) return 0;
  let normAccIdx: i32 = jsonInt(valObjGet(attrs, "NORMAL" as usize, 6), -1);
  let uvAccIdx: i32 = jsonInt(valObjGet(attrs, "TEXCOORD_0" as usize, 10), -1);
  let idxAccIdx: i32 = jsonInt(valObjGet(prim0, "indices" as usize, 7), -1);

  let posView: GlbAccessorView = resolveAccessor(root, binPtr, binLen, posAccIdx, 12, 3);
  if (posView.dataPtr == 0 || posView.count <= 0 || posView.componentType != 5126) return 0;

  let vCount: i32 = posView.count;
  let normView: GlbAccessorView = resolveAccessor(root, binPtr, binLen, normAccIdx, 12, 3);
  let hasNorm: bool = normView.dataPtr != 0 && normView.count >= vCount && normView.componentType == 5126;

  let uvView: GlbAccessorView = resolveAccessor(root, binPtr, binLen, uvAccIdx, 8, 2);
  let hasUv: bool = uvView.dataPtr != 0 && uvView.count >= vCount;

  let idxView: GlbAccessorView = resolveAccessor(root, binPtr, binLen, idxAccIdx, 2, 1);
  let hasIdx: bool = idxView.dataPtr != 0 && idxView.count > 0;
  let iCount: i32 = hasIdx ? idxView.count : vCount;

  let meshPtr: usize = stdAlloc(sizeof(GfxMesh));
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  mesh.vertexCount = vCount;
  mesh.indexCount = iCount;
  mesh.vbufId = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, vCount * GFX_VERTEX_STRIDE);
  mesh.ibufId = gfxCreateBuffer(devPtr, GFX_BUF_INDEX, iCount * 4);

  let vBufPtr: usize = gfxBufferDataPtr(devPtr, mesh.vbufId);
  let iBufPtr: usize = gfxBufferDataPtr(devPtr, mesh.ibufId);
  if (vBufPtr == 0 || iBufPtr == 0) return 0;

  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;

  for (let i: i32 = 0; i < vCount; i += 1) {
    let pOff: usize = posView.dataPtr + ((i * posView.stride) as usize);
    let px: f32 = readF32LE(pOff);
    let py: f32 = readF32LE(pOff + 4);
    let pz: f32 = readF32LE(pOff + 8);

    let nx: f32 = zero;
    let ny: f32 = one;
    let nz: f32 = zero;
    if (hasNorm) {
      let nOff: usize = normView.dataPtr + ((i * normView.stride) as usize);
      nx = readF32LE(nOff);
      ny = readF32LE(nOff + 4);
      nz = readF32LE(nOff + 8);
    }

    let u: f32 = zero;
    let v: f32 = zero;
    if (hasUv) {
      let uOff: usize = uvView.dataPtr + ((i * uvView.stride) as usize);
      if (uvView.componentType == 5126) {
        u = readF32LE(uOff);
        v = readF32LE(uOff + 4);
      } else if (uvView.componentType == 5121) {
        u = (load<u8>(uOff) as f32) / (255.0 as f32);
        v = (load<u8>(uOff + 1) as f32) / (255.0 as f32);
      } else if (uvView.componentType == 5123) {
        u = (readU16LE(uOff) as f32) / (65535.0 as f32);
        v = (readU16LE(uOff + 2) as f32) / (65535.0 as f32);
      }
    }

    gfxWriteVertex(vBufPtr, i, px, py, pz, nx, ny, nz, r, g, b, one, u, v);
  }

  for (let i: i32 = 0; i < iCount; i += 1) {
    let idxVal: i32 = i;
    if (hasIdx) {
      let iOff: usize = idxView.dataPtr + ((i * idxView.stride) as usize);
      if (idxView.componentType == 5121) {
        idxVal = load<u8>(iOff) as i32;
      } else if (idxView.componentType == 5123) {
        idxVal = readU16LE(iOff);
      } else if (idxView.componentType == 5125) {
        idxVal = readU32LE(iOff);
      }
    }
    if (idxVal < 0 || idxVal >= vCount) idxVal = 0;
    store<i32>(iBufPtr + ((i * 4) as usize), idxVal);
  }

  // Compute flat normals from triangles if NORMAL accessor was absent
  if (!hasNorm) {
    for (let t: i32 = 0; t + 2 < iCount; t += 3) {
      let i0: i32 = load<i32>(iBufPtr + ((t * 4) as usize));
      let i1: i32 = load<i32>(iBufPtr + (((t + 1) * 4) as usize));
      let i2: i32 = load<i32>(iBufPtr + (((t + 2) * 4) as usize));
      let vp0: usize = vBufPtr + ((i0 * GFX_VERTEX_STRIDE) as usize);
      let vp1: usize = vBufPtr + ((i1 * GFX_VERTEX_STRIDE) as usize);
      let vp2: usize = vBufPtr + ((i2 * GFX_VERTEX_STRIDE) as usize);
      let x0: f32 = load<f32>(vp0);
      let y0: f32 = load<f32>(vp0 + 4);
      let z0: f32 = load<f32>(vp0 + 8);
      let ux: f32 = load<f32>(vp1) - x0;
      let uy: f32 = load<f32>(vp1 + 4) - y0;
      let uz: f32 = load<f32>(vp1 + 8) - z0;
      let vx: f32 = load<f32>(vp2) - x0;
      let vy: f32 = load<f32>(vp2 + 4) - y0;
      let vz: f32 = load<f32>(vp2 + 8) - z0;
      let fnx: f32 = uy * vz - uz * vy;
      let fny: f32 = uz * vx - ux * vz;
      let fnz: f32 = ux * vy - uy * vx;
      let nLen: f32 = sqrtF32(fnx * fnx + fny * fny + fnz * fnz);
      if (nLen > (1.0e-6 as f32)) {
        let inv: f32 = (1.0 as f32) / nLen;
        fnx = fnx * inv;
        fny = fny * inv;
        fnz = fnz * inv;
        store<f32>(vp0 + 12, fnx);
        store<f32>(vp0 + 16, fny);
        store<f32>(vp0 + 20, fnz);
        store<f32>(vp1 + 12, fnx);
        store<f32>(vp1 + 16, fny);
        store<f32>(vp1 + 20, fnz);
        store<f32>(vp2 + 12, fnx);
        store<f32>(vp2 + 16, fny);
        store<f32>(vp2 + 20, fnz);
      }
    }
  }

  return meshPtr;
}
