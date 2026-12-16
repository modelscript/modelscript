// SPDX-License-Identifier: AGPL-3.0-or-later
// Track C Verification: Parametric Plant Meshes (geom3d), GLB Loader (gltf), & HDR/Sky (hdr).

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { absF32, sqrtF32 } from "../std/math/elementary";
import { mat4Identity, mat4New, mat4Translate, packRgba8Bytes } from "../std/gfx/math";
import {
  GFX_BACKEND_SOFT,
  GFX_BUF_INDEX,
  GFX_BUF_VERTEX,
  GFX_VERTEX_STRIDE,
  GfxBuffer,
  GfxTexture,
  gfxBufferDataPtr,
  gfxCreateDevice,
  gfxDeviceGetBuffer,
  gfxDeviceGetTexture,
} from "../std/gfx/rhi";
import { gfxSoftCountNonBgPixels, gfxSoftSubmit } from "../std/gfx/backend_soft";
import {
  GfxMesh,
  gfx3dBegin,
  gfx3dCreate,
  gfx3dDrawMesh,
  gfx3dEncoder,
  gfx3dEnd,
  gfx3dSetCamera,
} from "../std/gfx/gfx3d";
import {
  geomCreateCylinder,
  geomCreateFlangedPump,
  geomCreateHandwheelValve,
  geomCreateOpenBasin,
  geomCreatePipePolyline,
  geomCreateRibbedTank,
  geomCreateStairsAndHandrail,
} from "../std/gfx/geom3d";
import {
  GLB_CHUNK_BIN,
  GLB_CHUNK_JSON,
  GLB_MAGIC,
  GLB_VERSION,
  glbParseFirstMesh,
  glbValidateHeader,
} from "../std/gfx/gltf";
import { hdrDecodeRgbeToRgba8, hdrGenerateSkyTexture } from "../std/gfx/hdr";

function validateMesh(devPtr: usize, meshPtr: usize): i32 {
  if (meshPtr == 0) return 1;
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  if (mesh.vertexCount <= 0 || mesh.indexCount <= 0) return 2;
  if ((mesh.indexCount % 3) != 0) return 3;
  if (mesh.vbufId <= 0 || mesh.ibufId <= 0) return 4;

  let vbPtr: usize = gfxDeviceGetBuffer(devPtr, mesh.vbufId);
  let ibPtr: usize = gfxDeviceGetBuffer(devPtr, mesh.ibufId);
  if (vbPtr == 0 || ibPtr == 0) return 5;
  let vb: GfxBuffer = changetype<GfxBuffer>(vbPtr);
  let ib: GfxBuffer = changetype<GfxBuffer>(ibPtr);
  if ((vb.usage & GFX_BUF_VERTEX) == 0 || (ib.usage & GFX_BUF_INDEX) == 0) return 6;

  let vData: usize = gfxBufferDataPtr(devPtr, mesh.vbufId);
  let iData: usize = gfxBufferDataPtr(devPtr, mesh.ibufId);
  if (vData == 0 || iData == 0) return 7;

  for (let i: i32 = 0; i < mesh.vertexCount; i += 1) {
    let vp: usize = vData + ((i * GFX_VERTEX_STRIDE) as usize);
    let px: f32 = load<f32>(vp);
    let py: f32 = load<f32>(vp + 4);
    let pz: f32 = load<f32>(vp + 8);
    let nx: f32 = load<f32>(vp + 12);
    let ny: f32 = load<f32>(vp + 16);
    let nz: f32 = load<f32>(vp + 20);
    let ca: f32 = load<f32>(vp + 36);
    let u: f32 = load<f32>(vp + 40);
    let v: f32 = load<f32>(vp + 44);
    if (px != px || py != py || pz != pz) return 8;
    let nLen: f32 = sqrtF32(nx * nx + ny * ny + nz * nz);
    if (nLen < (0.95 as f32) || nLen > (1.05 as f32)) return 9;
    if (ca < (0.99 as f32) || u != u || v != v) return 10;
  }

  for (let i: i32 = 0; i < mesh.indexCount; i += 1) {
    let idx: i32 = load<i32>(iData + ((i * 4) as usize));
    if (idx < 0 || idx >= mesh.vertexCount) return 11;
  }

  return 0;
}

export fn allocTestBuf(bytes: i32): usize {
  return stdAlloc(bytes);
}

export fn testExternalGlb(bufPtr: usize, byteLen: i32): i32 {
  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 64, 64);
  if (devPtr == 0) return 100;
  if (glbValidateHeader(bufPtr, byteLen) != 1) return 101;
  let meshPtr: usize = glbParseFirstMesh(devPtr, bufPtr, byteLen, 0.4 as f32, 0.7 as f32, 0.9 as f32);
  let rc: i32 = validateMesh(devPtr, meshPtr);
  if (rc != 0) return 110 + rc;
  let mesh: GfxMesh = changetype<GfxMesh>(meshPtr);
  if (mesh.vertexCount < 3 || mesh.indexCount < 3) return 130;
  return 0;
}

function buildSyntheticGlb(outLenPtr: usize): usize {
  let jsonPtr: usize = "{'asset':{'version':'2.0'},'meshes':[{'primitives':[{'attributes':{'POSITION':0,'NORMAL':1,'TEXCOORD_0':2},'indices':3}]}],'buffers':[{'byteLength':104}],'bufferViews':[{'buffer':0,'byteOffset':0,'byteLength':36},{'buffer':0,'byteOffset':36,'byteLength':36},{'buffer':0,'byteOffset':72,'byteLength':24},{'buffer':0,'byteOffset':96,'byteLength':8}],'accessors':[{'bufferView':0,'componentType':5126,'count':3,'type':'VEC3'},{'bufferView':1,'componentType':5126,'count':3,'type':'VEC3'},{'bufferView':2,'componentType':5126,'count':3,'type':'VEC2'},{'bufferView':3,'componentType':5123,'count':3,'type':'SCALAR'}]}" as usize;
  let rawJsonLen: i32 = 0;
  while (load<u8>(jsonPtr + (rawJsonLen as usize)) != (0 as u8)) {
    rawJsonLen += 1;
  }
  let jsonPadLen: i32 = (rawJsonLen + 3) & -4;
  let binLen: i32 = 104;
  let totalLen: i32 = 12 + 8 + jsonPadLen + 8 + binLen;

  let buf: usize = stdAlloc(totalLen);
  store<i32>(buf, GLB_MAGIC);
  store<i32>(buf + 4, GLB_VERSION);
  store<i32>(buf + 8, totalLen);

  // JSON chunk
  store<i32>(buf + 12, jsonPadLen);
  store<i32>(buf + 16, GLB_CHUNK_JSON);
  let jDst: usize = buf + 20;
  for (let i: i32 = 0; i < rawJsonLen; i += 1) {
    let ch: u8 = load<u8>(jsonPtr + (i as usize));
    if (ch == (39 as u8)) ch = 34 as u8;
    store<u8>(jDst + (i as usize), ch);
  }
  for (let i: i32 = rawJsonLen; i < jsonPadLen; i += 1) {
    store<u8>(jDst + (i as usize), 32 as u8);
  }

  // BIN chunk
  let binHdrOff: usize = (20 + jsonPadLen) as usize;
  store<i32>(buf + binHdrOff, binLen);
  store<i32>(buf + binHdrOff + 4, GLB_CHUNK_BIN);
  let bDst: usize = buf + binHdrOff + 8;

  // POSITION (3 x vec3 f32 = 36 bytes)
  store<f32>(bDst + 0, -0.5 as f32);
  store<f32>(bDst + 4, 0.0 as f32);
  store<f32>(bDst + 8, 0.0 as f32);
  store<f32>(bDst + 12, 0.5 as f32);
  store<f32>(bDst + 16, 0.0 as f32);
  store<f32>(bDst + 20, 0.0 as f32);
  store<f32>(bDst + 24, 0.0 as f32);
  store<f32>(bDst + 28, 1.0 as f32);
  store<f32>(bDst + 32, 0.0 as f32);

  // NORMAL (3 x vec3 f32 = 36 bytes)
  for (let k: i32 = 0; k < 3; k += 1) {
    let nOff: usize = (36 + k * 12) as usize;
    store<f32>(bDst + nOff, 0.0 as f32);
    store<f32>(bDst + nOff + 4, 0.0 as f32);
    store<f32>(bDst + nOff + 8, 1.0 as f32);
  }

  // TEXCOORD_0 (3 x vec2 f32 = 24 bytes)
  store<f32>(bDst + 72, 0.0 as f32);
  store<f32>(bDst + 76, 0.0 as f32);
  store<f32>(bDst + 80, 1.0 as f32);
  store<f32>(bDst + 84, 0.0 as f32);
  store<f32>(bDst + 88, 0.5 as f32);
  store<f32>(bDst + 92, 1.0 as f32);

  // INDICES (3 x u16 = 6 bytes + 2 pad)
  store<u16>(bDst + 96, 0 as u16);
  store<u16>(bDst + 98, 1 as u16);
  store<u16>(bDst + 100, 2 as u16);
  store<u16>(bDst + 102, 0 as u16);

  store<i32>(outLenPtr, totalLen);
  return buf;
}

export fn runGeom3dTest(): i32 {
  stdArenaInit(128);

  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 128, 128);
  if (devPtr == 0) return 1;

  // 1. Cylinder
  let mCyl: usize = geomCreateCylinder(devPtr, 0.5 as f32, 1.8 as f32, 16, 0.8 as f32, 0.3 as f32, 0.2 as f32);
  if (validateMesh(devPtr, mCyl) != 0) return 10 + validateMesh(devPtr, mCyl);

  // 2. Pipe polyline with 4 points
  let pts: usize = stdAlloc(48);
  store<f32>(pts + 0, 0.0 as f32); store<f32>(pts + 4, 0.0 as f32); store<f32>(pts + 8, 0.0 as f32);
  store<f32>(pts + 12, 1.2 as f32); store<f32>(pts + 16, 0.0 as f32); store<f32>(pts + 20, 0.0 as f32);
  store<f32>(pts + 24, 1.2 as f32); store<f32>(pts + 28, 1.0 as f32); store<f32>(pts + 32, 0.0 as f32);
  store<f32>(pts + 36, 1.2 as f32); store<f32>(pts + 40, 1.0 as f32); store<f32>(pts + 44, 1.2 as f32);
  let mPipe: usize = geomCreatePipePolyline(devPtr, pts, 4, 0.12 as f32, 10, 0.2 as f32, 0.6 as f32, 0.9 as f32);
  if (validateMesh(devPtr, mPipe) != 0) return 20 + validateMesh(devPtr, mPipe);

  // 3. Ribbed tank
  let mTank: usize = geomCreateRibbedTank(devPtr, 1.0 as f32, 2.5 as f32, 16, 0.6 as f32, 0.65 as f32, 0.7 as f32);
  if (validateMesh(devPtr, mTank) != 0) return 30 + validateMesh(devPtr, mTank);

  // 4. Open basin
  let mBasin: usize = geomCreateOpenBasin(devPtr, 3.0 as f32, 2.0 as f32, 1.2 as f32, 0.15 as f32, 0.5 as f32, 0.55 as f32, 0.6 as f32);
  if (validateMesh(devPtr, mBasin) != 0) return 40 + validateMesh(devPtr, mBasin);

  // 5. Flanged pump
  let mPump: usize = geomCreateFlangedPump(devPtr, 1.0 as f32, 0.15 as f32, 0.45 as f32, 0.8 as f32);
  if (validateMesh(devPtr, mPump) != 0) return 50 + validateMesh(devPtr, mPump);

  // 6. Handwheel valve (check two wheel angles differ)
  let mValve0: usize = geomCreateHandwheelValve(devPtr, 1.0 as f32, 0.0 as f32, 0.3 as f32, 0.7 as f32, 0.4 as f32);
  let mValve45: usize = geomCreateHandwheelValve(devPtr, 1.0 as f32, 45.0 as f32, 0.3 as f32, 0.7 as f32, 0.4 as f32);
  if (validateMesh(devPtr, mValve0) != 0) return 60 + validateMesh(devPtr, mValve0);
  if (validateMesh(devPtr, mValve45) != 0) return 60 + validateMesh(devPtr, mValve45);
  let vMesh0: GfxMesh = changetype<GfxMesh>(mValve0);
  let vMesh45: GfxMesh = changetype<GfxMesh>(mValve45);
  let vPtr0: usize = gfxBufferDataPtr(devPtr, vMesh0.vbufId);
  let vPtr45: usize = gfxBufferDataPtr(devPtr, vMesh45.vbufId);
  let diffSum: f32 = 0.0 as f32;
  for (let i: i32 = 0; i < vMesh0.vertexCount; i += 1) {
    let off: usize = (i * GFX_VERTEX_STRIDE) as usize;
    diffSum = diffSum + absF32(load<f32>(vPtr0 + off) - load<f32>(vPtr45 + off));
    diffSum = diffSum + absF32(load<f32>(vPtr0 + off + 8) - load<f32>(vPtr45 + off + 8));
  }
  if (diffSum < (0.01 as f32)) return 69;

  // 7. Stairs & handrail
  let mStairs: usize = geomCreateStairsAndHandrail(devPtr, 1.2 as f32, 2.4 as f32, 8, 0.75 as f32, 0.75 as f32, 0.78 as f32);
  if (validateMesh(devPtr, mStairs) != 0) return 70 + validateMesh(devPtr, mStairs);

  // Render a frame with software 3D pipeline to confirm rasterization works
  let g3d: usize = gfx3dCreate(devPtr);
  if (g3d == 0) return 78;
  gfx3dSetCamera(g3d, 3.0 as f32, 2.5 as f32, 4.0 as f32, 0.0 as f32, 0.6 as f32, 0.0 as f32, 50.0 as f32, 0.1 as f32, 50.0 as f32);
  let bg: i32 = packRgba8Bytes(10, 15, 25, 255);
  let modelMat: usize = mat4New();
  mat4Identity(modelMat);
  gfx3dBegin(g3d, bg);
  gfx3dDrawMesh(g3d, mPump, modelMat);
  mat4Translate(modelMat, -1.6 as f32, 0.0 as f32, 0.0 as f32);
  gfx3dDrawMesh(g3d, mValve45, modelMat);
  gfx3dEnd(g3d);
  gfxSoftSubmit(devPtr, gfx3dEncoder(g3d));
  if (gfxSoftCountNonBgPixels(devPtr, bg) < 200) return 79;

  // 8. HDR RGBE decoder & procedural sky texture
  let skyTexId: i32 = hdrGenerateSkyTexture(devPtr, 64, 32);
  if (skyTexId <= 0) return 80;
  let skyTexPtr: usize = gfxDeviceGetTexture(devPtr, skyTexId);
  if (skyTexPtr == 0) return 81;
  let skyTex: GfxTexture = changetype<GfxTexture>(skyTexPtr);
  if (skyTex.width != 64 || skyTex.height != 32 || skyTex.dataPtr == 0) return 82;

  let zenithPx: i32 = load<i32>(skyTex.dataPtr);
  let nadirPx: i32 = load<i32>(skyTex.dataPtr + ((31 * 64 * 4) as usize));
  if (zenithPx == nadirPx) return 83;
  if (((zenithPx >> 24) & 255) != 255 || ((nadirPx >> 24) & 255) != 255) return 84;

  // Decode 3 RGBE pixels
  let rgbeIn: usize = stdAlloc(12);
  let rgbaOut: usize = stdAlloc(12);
  // Pixel 0: zero
  store<u8>(rgbeIn + 0, 0 as u8); store<u8>(rgbeIn + 1, 0 as u8); store<u8>(rgbeIn + 2, 0 as u8); store<u8>(rgbeIn + 3, 0 as u8);
  // Pixel 1: 128,128,128,129 -> linear (1.0, 1.0, 1.0)
  store<u8>(rgbeIn + 4, 128 as u8); store<u8>(rgbeIn + 5, 128 as u8); store<u8>(rgbeIn + 6, 128 as u8); store<u8>(rgbeIn + 7, 129 as u8);
  // Pixel 2: 255,64,0,134 -> bright orange-red
  store<u8>(rgbeIn + 8, 255 as u8); store<u8>(rgbeIn + 9, 64 as u8); store<u8>(rgbeIn + 10, 0 as u8); store<u8>(rgbeIn + 11, 134 as u8);

  if (hdrDecodeRgbeToRgba8(rgbeIn, 3, rgbaOut) != 0) return 85;
  let p0: i32 = load<i32>(rgbaOut + 0);
  let p1: i32 = load<i32>(rgbaOut + 4);
  let p2: i32 = load<i32>(rgbaOut + 8);
  if (p0 != packRgba8Bytes(0, 0, 0, 255)) return 86;
  let p1r: i32 = p1 & 255;
  let p1g: i32 = (p1 >> 8) & 255;
  let p1b: i32 = (p1 >> 16) & 255;
  let p1a: i32 = (p1 >> 24) & 255;
  if (p1a != 255 || p1r != p1g || p1g != p1b || p1r < 170 || p1r > 200) return 87;
  let p2r: i32 = p2 & 255;
  let p2g: i32 = (p2 >> 8) & 255;
  let p2b: i32 = (p2 >> 16) & 255;
  let p2a: i32 = (p2 >> 24) & 255;
  if (p2a != 255 || p2r <= p2g || p2g <= p2b || p2b != 0) return 88;

  // 9. GLB validator & parser
  let badGlb: usize = stdAlloc(16);
  store<i32>(badGlb, 0x12345678);
  if (glbValidateHeader(badGlb, 16) != 0) return 90;

  let lenPtr: usize = stdAlloc(4);
  let glbPtr: usize = buildSyntheticGlb(lenPtr);
  let glbLen: i32 = load<i32>(lenPtr);
  if (glbValidateHeader(glbPtr, glbLen) != 1) return 91;

  let mGlb: usize = glbParseFirstMesh(devPtr, glbPtr, glbLen, 0.9 as f32, 0.4 as f32, 0.2 as f32);
  if (mGlb == 0) return 9200;
  let glbVrc: i32 = validateMesh(devPtr, mGlb);
  if (glbVrc != 0) return 9200 + glbVrc;
  let glbMesh: GfxMesh = changetype<GfxMesh>(mGlb);
  if (glbMesh.vertexCount != 3 || glbMesh.indexCount != 3) return 93;

  return 0;
}

export fn main(): i32 {
  return runGeom3dTest();
}
