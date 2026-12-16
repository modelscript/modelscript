// SPDX-License-Identifier: AGPL-3.0-or-later
// High-Level 2D Batched Renderer built on RHI (Backend-Agnostic Command Encoding).

import { stdAlloc } from "../alloc/arena";
import { cosF32, MATH_TWO_PI, sinF32 } from "../math/elementary";
import { mat4Ortho } from "./math";
import {
  GFX_BLEND_ALPHA,
  GFX_BUF_UNIFORM,
  GFX_BUF_VERTEX,
  GFX_CULL_NONE,
  GFX_TOPO_LINES,
  GFX_TOPO_TRIANGLES,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCmdBeginPass,
  gfxCmdDraw,
  gfxCmdEndPass,
  gfxCmdSetPipeline,
  gfxCmdSetTexture,
  gfxCmdSetUniform,
  gfxCmdSetVertexBuffer,
  gfxCreateBuffer,
  gfxCreateEncoder,
  gfxCreatePipeline,
  GfxDevice,
  gfxEncoderReset,
  gfxWriteVertex,
} from "./rhi";

export struct Gfx2d {
  devPtr: usize;
  encPtr: usize;
  pipeTriId: i32;
  pipeLineId: i32;
  vbufId: i32;
  ubufId: i32;
  vtxCount: i32;
  maxVerts: i32;
  lineVbufId: i32;
  lineVtxCount: i32;
  maxLineVerts: i32;
  texVbufId: i32;
  texVtxCount: i32;
  maxTexVerts: i32;
  texCallsPtr: usize;
  texCallCount: i32;
  maxTexCalls: i32;
}

function growVertexBuffer(
  devPtr: usize,
  oldBufId: i32,
  curVerts: i32,
  newMaxVerts: i32
): i32 {
  let newBufId: i32 = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, newMaxVerts * GFX_VERTEX_STRIDE);
  if (newBufId == 0) return oldBufId;
  let srcPtr: usize = gfxBufferDataPtr(devPtr, oldBufId);
  let dstPtr: usize = gfxBufferDataPtr(devPtr, newBufId);
  if (srcPtr != 0 && dstPtr != 0 && curVerts > 0) {
    let copyBytes: i32 = curVerts * GFX_VERTEX_STRIDE;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(dstPtr + off, load<u8>(srcPtr + off));
    }
  }
  return newBufId;
}

function writeQuadVertices(
  vPtr: usize,
  idx: i32,
  x: f32,
  y: f32,
  w: f32,
  h: f32,
  u0: f32,
  v0: f32,
  u1: f32,
  v1: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  let z: f32 = 0.0 as f32;
  let x1: f32 = x + w;
  let y1: f32 = y + h;
  gfxWriteVertex(vPtr, idx,     x,  y,  z, z, z, z, r, g, b, a, u0, v0);
  gfxWriteVertex(vPtr, idx + 1, x1, y,  z, z, z, z, r, g, b, a, u1, v0);
  gfxWriteVertex(vPtr, idx + 2, x1, y1, z, z, z, z, r, g, b, a, u1, v1);
  gfxWriteVertex(vPtr, idx + 3, x,  y,  z, z, z, z, r, g, b, a, u0, v0);
  gfxWriteVertex(vPtr, idx + 4, x1, y1, z, z, z, z, r, g, b, a, u1, v1);
  gfxWriteVertex(vPtr, idx + 5, x,  y1, z, z, z, z, r, g, b, a, u0, v1);
}

export fn gfx2dCreate(devPtr: usize, maxQuads: i32): usize {
  if (devPtr == 0) return 0;
  let quads: i32 = maxQuads > 0 ? maxQuads : 256;
  let maxVerts: i32 = quads * 6;
  let maxLineVerts: i32 = quads * 8;

  let ctxPtr: usize = stdAlloc(sizeof(Gfx2d));
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  ctx.devPtr = devPtr;
  ctx.encPtr = gfxCreateEncoder(64);
  ctx.pipeTriId = gfxCreatePipeline(devPtr, GFX_TOPO_TRIANGLES, GFX_BLEND_ALPHA, GFX_CULL_NONE, 0);
  ctx.pipeLineId = gfxCreatePipeline(devPtr, GFX_TOPO_LINES, GFX_BLEND_ALPHA, GFX_CULL_NONE, 0);
  ctx.vbufId = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, maxVerts * GFX_VERTEX_STRIDE);
  ctx.lineVbufId = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, maxLineVerts * GFX_VERTEX_STRIDE);
  ctx.ubufId = gfxCreateBuffer(devPtr, GFX_BUF_UNIFORM, 64);
  ctx.vtxCount = 0;
  ctx.maxVerts = maxVerts;
  ctx.lineVtxCount = 0;
  ctx.maxLineVerts = maxLineVerts;
  ctx.texVbufId = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, maxVerts * GFX_VERTEX_STRIDE);
  ctx.texVtxCount = 0;
  ctx.maxTexVerts = maxVerts;
  ctx.maxTexCalls = quads;
  ctx.texCallCount = 0;
  ctx.texCallsPtr = stdAlloc(quads * 12);

  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  let uPtr: usize = gfxBufferDataPtr(devPtr, ctx.ubufId);
  mat4Ortho(
    uPtr,
    0.0 as f32,
    dev.width as f32,
    dev.height as f32,
    0.0 as f32,
    -1.0 as f32,
    1.0 as f32
  );
  return ctxPtr;
}

export fn gfx2dBegin(ctxPtr: usize, clearRgba8: i32): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  ctx.vtxCount = 0;
  ctx.lineVtxCount = 0;
  ctx.texVtxCount = 0;
  ctx.texCallCount = 0;
  gfxEncoderReset(ctx.encPtr);
  gfxCmdBeginPass(ctx.encPtr, clearRgba8, 1.0 as f32, 0);
}

export fn gfx2dFillRect(
  ctxPtr: usize,
  x: f32,
  y: f32,
  w: f32,
  h: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  if (ctx.vtxCount + 6 > ctx.maxVerts) {
    let newMax: i32 = ctx.maxVerts > 0 ? ctx.maxVerts * 2 : 1536;
    while (ctx.vtxCount + 6 > newMax) newMax *= 2;
    ctx.vbufId = growVertexBuffer(ctx.devPtr, ctx.vbufId, ctx.vtxCount, newMax);
    ctx.maxVerts = newMax;
  }
  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, ctx.vbufId);
  let idx: i32 = ctx.vtxCount;
  let z: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  writeQuadVertices(vPtr, idx, x, y, w, h, z, z, one, one, r, g, b, a);
  ctx.vtxCount = idx + 6;
}

export fn gfx2dDrawTexturedRect(
  ctxPtr: usize,
  texId: i32,
  x: f32,
  y: f32,
  w: f32,
  h: f32,
  u0: f32,
  v0: f32,
  u1: f32,
  v1: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  if (ctxPtr == 0 || texId <= 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  if (ctx.texVtxCount + 6 > ctx.maxTexVerts) {
    let newMax: i32 = ctx.maxTexVerts > 0 ? ctx.maxTexVerts * 2 : 1536;
    while (ctx.texVtxCount + 6 > newMax) newMax *= 2;
    ctx.texVbufId = growVertexBuffer(ctx.devPtr, ctx.texVbufId, ctx.texVtxCount, newMax);
    ctx.maxTexVerts = newMax;
  }
  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, ctx.texVbufId);
  let idx: i32 = ctx.texVtxCount;
  writeQuadVertices(vPtr, idx, x, y, w, h, u0, v0, u1, v1, r, g, b, a);
  ctx.texVtxCount = idx + 6;

  if (ctx.texCallCount > 0) {
    let prevPtr: usize = ctx.texCallsPtr + (((ctx.texCallCount - 1) * 12) as usize);
    if (load<i32>(prevPtr) == texId) {
      let prevFirst: i32 = load<i32>(prevPtr + 4);
      let prevCount: i32 = load<i32>(prevPtr + 8);
      if (prevFirst + prevCount == idx) {
        store<i32>(prevPtr + 8, prevCount + 6);
        return;
      }
    }
  }

  if (ctx.texCallCount >= ctx.maxTexCalls) {
    let newCap: i32 = ctx.maxTexCalls > 0 ? ctx.maxTexCalls * 2 : 256;
    let newCalls: usize = stdAlloc(newCap * 12);
    let copyBytes: i32 = ctx.texCallCount * 12;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newCalls + off, load<u8>(ctx.texCallsPtr + off));
    }
    ctx.texCallsPtr = newCalls;
    ctx.maxTexCalls = newCap;
  }
  let slotPtr: usize = ctx.texCallsPtr + ((ctx.texCallCount * 12) as usize);
  store<i32>(slotPtr, texId);
  store<i32>(slotPtr + 4, idx);
  store<i32>(slotPtr + 8, 6);
  ctx.texCallCount += 1;
}

export fn gfx2dDrawLine(
  ctxPtr: usize,
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  if (ctx.lineVtxCount + 2 > ctx.maxLineVerts) return;
  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, ctx.lineVbufId);
  let idx: i32 = ctx.lineVtxCount;
  let z: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  gfxWriteVertex(vPtr, idx,     x0, y0, z, z, z, z, r, g, b, a, z, z);
  gfxWriteVertex(vPtr, idx + 1, x1, y1, z, z, z, z, r, g, b, a, one, z);
  ctx.lineVtxCount = idx + 2;
}

export fn gfx2dStrokeRect(
  ctxPtr: usize,
  x: f32,
  y: f32,
  w: f32,
  h: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  let x1: f32 = x + w;
  let y1: f32 = y + h;
  gfx2dDrawLine(ctxPtr, x, y, x1, y, r, g, b, a);
  gfx2dDrawLine(ctxPtr, x1, y, x1, y1, r, g, b, a);
  gfx2dDrawLine(ctxPtr, x1, y1, x, y1, r, g, b, a);
  gfx2dDrawLine(ctxPtr, x, y1, x, y, r, g, b, a);
}

export fn gfx2dFillTriangle(
  ctxPtr: usize,
  x0: f32,
  y0: f32,
  x1: f32,
  y1: f32,
  x2: f32,
  y2: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  if (ctx.vtxCount + 3 > ctx.maxVerts) return;
  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, ctx.vbufId);
  let idx: i32 = ctx.vtxCount;
  let z: f32 = 0.0 as f32;
  let half: f32 = 0.5 as f32;
  let one: f32 = 1.0 as f32;
  gfxWriteVertex(vPtr, idx,     x0, y0, z, z, z, z, r, g, b, a, z, z);
  gfxWriteVertex(vPtr, idx + 1, x1, y1, z, z, z, z, r, g, b, a, one, z);
  gfxWriteVertex(vPtr, idx + 2, x2, y2, z, z, z, z, r, g, b, a, half, one);
  ctx.vtxCount = idx + 3;
}

export fn gfx2dFillCircle(
  ctxPtr: usize,
  cx: f32,
  cy: f32,
  radius: f32,
  segments: i32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  let segs: i32 = segments >= 3 ? segments : 16;
  if (ctx.vtxCount + segs * 3 > ctx.maxVerts) return;
  let vPtr: usize = gfxBufferDataPtr(ctx.devPtr, ctx.vbufId);
  let idx: i32 = ctx.vtxCount;
  let z: f32 = 0.0 as f32;
  let half: f32 = 0.5 as f32;
  let dTheta: f64 = MATH_TWO_PI / (segs as f64);

  for (let i: i32 = 0; i < segs; i += 1) {
    let t0: f32 = ((i as f64) * dTheta) as f32;
    let t1: f32 = (((i + 1) as f64) * dTheta) as f32;
    let px0: f32 = cx + cosF32(t0) * radius;
    let py0: f32 = cy + sinF32(t0) * radius;
    let px1: f32 = cx + cosF32(t1) * radius;
    let py1: f32 = cy + sinF32(t1) * radius;
    gfxWriteVertex(vPtr, idx,     cx,  cy,  z, z, z, z, r, g, b, a, half, half);
    gfxWriteVertex(vPtr, idx + 1, px0, py0, z, z, z, z, r, g, b, a, half, half);
    gfxWriteVertex(vPtr, idx + 2, px1, py1, z, z, z, z, r, g, b, a, half, half);
    idx += 3;
  }
  ctx.vtxCount = idx;
}

function packGlyph(
  r0: i32,
  r1: i32,
  r2: i32,
  r3: i32,
  r4: i32,
  r5: i32,
  r6: i32
): i64 {
  return ((r0 & 31) as i64) |
    (((r1 & 31) as i64) << (5 as i64)) |
    (((r2 & 31) as i64) << (10 as i64)) |
    (((r3 & 31) as i64) << (15 as i64)) |
    (((r4 & 31) as i64) << (20 as i64)) |
    (((r5 & 31) as i64) << (25 as i64)) |
    (((r6 & 31) as i64) << (30 as i64));
}

function glyphBitmap5x7(ch: i32): i64 {
  if (ch == 32) return 0 as i64; // ' '
  if (ch == 33) return packGlyph(4, 4, 4, 4, 4, 0, 4); // '!'
  if (ch == 37) return packGlyph(24, 25, 2, 4, 8, 19, 3); // '%'
  if (ch == 40) return packGlyph(2, 4, 8, 8, 8, 4, 2); // '('
  if (ch == 41) return packGlyph(8, 4, 2, 2, 2, 4, 8); // ')'
  if (ch == 43) return packGlyph(0, 4, 4, 31, 4, 4, 0); // '+'
  if (ch == 44) return packGlyph(0, 0, 0, 0, 0, 4, 8); // ','
  if (ch == 45) return packGlyph(0, 0, 0, 31, 0, 0, 0); // '-'
  if (ch == 46) return packGlyph(0, 0, 0, 0, 0, 4, 4); // '.'
  if (ch == 47) return packGlyph(1, 1, 2, 4, 8, 16, 16); // '/'
  if (ch == 48) return packGlyph(14, 17, 19, 21, 25, 17, 14); // '0'
  if (ch == 49) return packGlyph(4, 12, 4, 4, 4, 4, 14); // '1'
  if (ch == 50) return packGlyph(14, 17, 1, 2, 4, 8, 31); // '2'
  if (ch == 51) return packGlyph(14, 17, 1, 14, 1, 17, 14); // '3'
  if (ch == 52) return packGlyph(2, 6, 10, 18, 31, 2, 2); // '4'
  if (ch == 53) return packGlyph(31, 16, 30, 1, 1, 17, 14); // '5'
  if (ch == 54) return packGlyph(6, 8, 16, 30, 17, 17, 14); // '6'
  if (ch == 55) return packGlyph(31, 1, 2, 4, 8, 8, 8); // '7'
  if (ch == 56) return packGlyph(14, 17, 17, 14, 17, 17, 14); // '8'
  if (ch == 57) return packGlyph(14, 17, 17, 15, 1, 2, 12); // '9'
  if (ch == 58) return packGlyph(0, 4, 4, 0, 4, 4, 0); // ':'
  if (ch == 61) return packGlyph(0, 0, 31, 0, 31, 0, 0); // '='
  if (ch == 63) return packGlyph(14, 17, 1, 2, 4, 0, 4); // '?'
  if (ch == 65) return packGlyph(14, 17, 17, 31, 17, 17, 17); // 'A'
  if (ch == 66) return packGlyph(30, 17, 17, 30, 17, 17, 30); // 'B'
  if (ch == 67) return packGlyph(14, 17, 16, 16, 16, 17, 14); // 'C'
  if (ch == 68) return packGlyph(28, 18, 17, 17, 17, 18, 28); // 'D'
  if (ch == 69) return packGlyph(31, 16, 16, 30, 16, 16, 31); // 'E'
  if (ch == 70) return packGlyph(31, 16, 16, 30, 16, 16, 16); // 'F'
  if (ch == 71) return packGlyph(14, 17, 16, 23, 17, 17, 15); // 'G'
  if (ch == 72) return packGlyph(17, 17, 17, 31, 17, 17, 17); // 'H'
  if (ch == 73) return packGlyph(14, 4, 4, 4, 4, 4, 14); // 'I'
  if (ch == 74) return packGlyph(7, 2, 2, 2, 2, 18, 12); // 'J'
  if (ch == 75) return packGlyph(17, 18, 20, 24, 20, 18, 17); // 'K'
  if (ch == 76) return packGlyph(16, 16, 16, 16, 16, 16, 31); // 'L'
  if (ch == 77) return packGlyph(17, 27, 21, 21, 17, 17, 17); // 'M'
  if (ch == 78) return packGlyph(17, 17, 25, 21, 19, 17, 17); // 'N'
  if (ch == 79) return packGlyph(14, 17, 17, 17, 17, 17, 14); // 'O'
  if (ch == 80) return packGlyph(30, 17, 17, 30, 16, 16, 16); // 'P'
  if (ch == 81) return packGlyph(14, 17, 17, 17, 21, 18, 13); // 'Q'
  if (ch == 82) return packGlyph(30, 17, 17, 30, 20, 18, 17); // 'R'
  if (ch == 83) return packGlyph(15, 16, 16, 14, 1, 1, 30); // 'S'
  if (ch == 84) return packGlyph(31, 4, 4, 4, 4, 4, 4); // 'T'
  if (ch == 85) return packGlyph(17, 17, 17, 17, 17, 17, 14); // 'U'
  if (ch == 86) return packGlyph(17, 17, 17, 17, 17, 10, 4); // 'V'
  if (ch == 87) return packGlyph(17, 17, 17, 21, 21, 27, 17); // 'W'
  if (ch == 88) return packGlyph(17, 17, 10, 4, 10, 17, 17); // 'X'
  if (ch == 89) return packGlyph(17, 17, 10, 4, 4, 4, 4); // 'Y'
  if (ch == 90) return packGlyph(31, 1, 2, 4, 8, 16, 31); // 'Z'
  if (ch == 95) return packGlyph(0, 0, 0, 0, 0, 0, 31); // '_'
  return 0 as i64;
}

export fn gfx2dDrawText(
  ctxPtr: usize,
  textPtr: usize,
  textLen: i32,
  x: f32,
  y: f32,
  scale: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): void {
  if (ctxPtr == 0 || textPtr == 0 || textLen <= 0) return;
  let sc: f32 = scale > (0.0 as f32) ? scale : (1.0 as f32);
  let curX: f32 = x;
  let curY: f32 = y;

  for (let i: i32 = 0; i < textLen; i += 1) {
    let ch: i32 = load<u8>(textPtr + (i as usize)) as i32;
    if (ch == 10) {
      curX = x;
      curY = curY + (8.0 as f32) * sc;
      continue;
    }
    if (ch >= 97 && ch <= 122) {
      ch -= 32;
    }
    let bits: i64 = glyphBitmap5x7(ch);
    if (bits != (0 as i64)) {
      for (let row: i32 = 0; row < 7; row += 1) {
        let rowBits: i32 = ((bits >> ((row * 5) as i64)) & (31 as i64)) as i32;
        if (rowBits != 0) {
          let col: i32 = 0;
          while (col < 5) {
            if ((rowBits & (16 >> col)) != 0) {
              let runEnd: i32 = col + 1;
              while (runEnd < 5 && (rowBits & (16 >> runEnd)) != 0) {
                runEnd += 1;
              }
              gfx2dFillRect(
                ctxPtr,
                curX + (col as f32) * sc,
                curY + (row as f32) * sc,
                ((runEnd - col) as f32) * sc,
                sc,
                r,
                g,
                b,
                a
              );
              col = runEnd;
            } else {
              col += 1;
            }
          }
        }
      }
    }
    curX = curX + (6.0 as f32) * sc;
  }
}

export fn gfx2dFlush(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  let dev: GfxDevice = changetype<GfxDevice>(ctx.devPtr);
  let uPtr: usize = gfxBufferDataPtr(ctx.devPtr, ctx.ubufId);
  mat4Ortho(
    uPtr,
    0.0 as f32,
    dev.width as f32,
    dev.height as f32,
    0.0 as f32,
    -1.0 as f32,
    1.0 as f32
  );

  if (ctx.vtxCount > 0) {
    gfxCmdSetPipeline(ctx.encPtr, ctx.pipeTriId);
    gfxCmdSetUniform(ctx.encPtr, ctx.ubufId, 0, 64);
    gfxCmdSetVertexBuffer(ctx.encPtr, ctx.vbufId, 0);
    gfxCmdDraw(ctx.encPtr, ctx.vtxCount, 0);
  }
  if (ctx.texCallCount > 0) {
    gfxCmdSetPipeline(ctx.encPtr, ctx.pipeTriId);
    gfxCmdSetUniform(ctx.encPtr, ctx.ubufId, 0, 64);
    gfxCmdSetVertexBuffer(ctx.encPtr, ctx.texVbufId, 0);
    for (let i: i32 = 0; i < ctx.texCallCount; i += 1) {
      let callPtr: usize = ctx.texCallsPtr + ((i * 12) as usize);
      let texId: i32 = load<i32>(callPtr);
      let firstVert: i32 = load<i32>(callPtr + 4);
      let vertCount: i32 = load<i32>(callPtr + 8);
      gfxCmdSetTexture(ctx.encPtr, texId);
      gfxCmdDraw(ctx.encPtr, vertCount, firstVert);
    }
    gfxCmdSetTexture(ctx.encPtr, 0);
  }
  if (ctx.lineVtxCount > 0) {
    gfxCmdSetPipeline(ctx.encPtr, ctx.pipeLineId);
    gfxCmdSetUniform(ctx.encPtr, ctx.ubufId, 0, 64);
    gfxCmdSetVertexBuffer(ctx.encPtr, ctx.lineVbufId, 0);
    gfxCmdDraw(ctx.encPtr, ctx.lineVtxCount, 0);
  }
  gfxCmdEndPass(ctx.encPtr);
}

export fn gfx2dEncoder(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  let ctx: Gfx2d = changetype<Gfx2d>(ctxPtr);
  return ctx.encPtr;
}
