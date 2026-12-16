// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript Software Rasterizer Backend executing RHI GfxEncoder command streams.

import { stdAlloc } from "../alloc/arena";
import { clampF32, maxF32, minF32, sqrtF32 } from "../math/elementary";
import { packRgba8 } from "./math";
import {
  GFX_BLEND_ALPHA,
  GFX_CMD_BEGIN_PASS,
  GFX_CMD_DRAW,
  GFX_CMD_DRAW_INDEXED,
  GFX_CMD_DRAW_INDEXED_INSTANCED,
  GFX_CMD_DRAW_INSTANCED,
  GFX_CMD_END_PASS,
  GFX_CMD_SET_IBUF,
  GFX_CMD_SET_PIPELINE,
  GFX_CMD_SET_RENDER_TARGET,
  GFX_CMD_SET_SHADER,
  GFX_CMD_SET_TEXTURE,
  GFX_CMD_SET_TEXTURE_SLOT,
  GFX_CMD_SET_UNIFORM,
  GFX_CMD_SET_VBUF,
  GFX_CMD_SET_VIEWPORT,
  GFX_CULL_BACK,
  GFX_FMT_ALPHA8,
  GFX_FMT_BGRA8,
  GFX_FMT_RGBA8,
  GFX_MSAA_4X,
  GFX_TEX_FILTER_LINEAR,
  GFX_TEX_MIPMAP,
  GFX_TOPO_LINES,
  GFX_TOPO_TRIANGLES,
  GFX_VERTEX_STRIDE,
  GfxBuffer,
  GfxDevice,
  gfxDeviceGetBuffer,
  gfxDeviceGetPipeline,
  gfxDeviceGetTexture,
  GfxEncoder,
  GfxPipeline,
  GfxTexture,
} from "./rhi";

function blendPixelRgba8(dst: i32, sr: f32, sg: f32, sb: f32, sa: f32): i32 {
  let inv255: f32 = (1.0 as f32) / (255.0 as f32);
  let dr: f32 = ((dst & 255) as f32) * inv255;
  let dg: f32 = (((dst >> 8) & 255) as f32) * inv255;
  let db: f32 = (((dst >> 16) & 255) as f32) * inv255;
  let da: f32 = (((dst >> 24) & 255) as f32) * inv255;
  let invA: f32 = (1.0 as f32) - sa;
  return packRgba8(
    sr * sa + dr * invA,
    sg * sa + dg * invA,
    sb * sa + db * invA,
    sa + da * invA
  );
}

function writePixel(
  dev: GfxDevice,
  px: i32,
  py: i32,
  z: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32,
  blend: i32,
  depthTest: i32
): void {
  if (px < 0 || py < 0 || px >= dev.width || py >= dev.height) return;
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  if (z < zero || z > one) return;
  let idx: i32 = py * dev.width + px;
  let off: usize = (idx * 4) as usize;
  let useDepth: i32 = (depthTest & 1) != 0 ? 1 : 0;
  if (useDepth != 0) {
    let curZ: f32 = load<f32>(dev.depthPtr + off);
    if (z >= curZ) return;
  }
  let colorAddr: usize = dev.colorPtr + off;
  let outColor: i32 = 0;
  if (blend == GFX_BLEND_ALPHA) {
    outColor = blendPixelRgba8(load<i32>(colorAddr), r, g, b, a);
  } else {
    outColor = packRgba8(r, g, b, a);
  }
  store<i32>(colorAddr, outColor);
  if (useDepth != 0) {
    store<f32>(dev.depthPtr + off, z);
  }
}

function floorToI32(x: f32): i32 {
  let xi: i32 = x as i32;
  return (xi as f32) > x ? xi - 1 : xi;
}

function ceilToI32(x: f32): i32 {
  let xi: i32 = x as i32;
  return (xi as f32) < x ? xi + 1 : xi;
}

function clampCoord(v: i32, limit: i32): i32 {
  if (v < 0) return 0;
  if (v >= limit) return limit - 1;
  return v;
}

function loadTexelPackedRgba8(
  texDataPtr: usize,
  texW: i32,
  texFmt: i32,
  tx: i32,
  ty: i32
): i32 {
  if (texFmt == GFX_FMT_ALPHA8) {
    let tOff: usize = (ty * texW + tx) as usize;
    let a: i32 = load<u8>(texDataPtr + tOff) as i32;
    return (a << 24) | 0x00FFFFFF;
  }
  let tOff: usize = ((ty * texW + tx) * 4) as usize;
  if (texFmt == GFX_FMT_BGRA8) {
    let b: i32 = load<u8>(texDataPtr + tOff) as i32;
    let g: i32 = load<u8>(texDataPtr + tOff + 1) as i32;
    let r: i32 = load<u8>(texDataPtr + tOff + 2) as i32;
    let a: i32 = load<u8>(texDataPtr + tOff + 3) as i32;
    return r | (g << 8) | (b << 16) | (a << 24);
  }
  if (texFmt == GFX_FMT_RGBA8) {
    let r: i32 = load<u8>(texDataPtr + tOff) as i32;
    let g: i32 = load<u8>(texDataPtr + tOff + 1) as i32;
    let b: i32 = load<u8>(texDataPtr + tOff + 2) as i32;
    let a: i32 = load<u8>(texDataPtr + tOff + 3) as i32;
    return r | (g << 8) | (b << 16) | (a << 24);
  }
  return -1;
}

function rasterizeTriangle(
  dev: GfxDevice,
  vpX: i32,
  vpY: i32,
  vpW: i32,
  vpH: i32,
  pipe: GfxPipeline,
  vbufPtr: usize,
  uboPtr: usize,
  uboLen: i32,
  curTexPtr: usize,
  i0: i32,
  i1: i32,
  i2: i32
): void {
  if (i0 < 0 || i1 < 0 || i2 < 0 || vpW <= 0 || vpH <= 0) return;
  let vp0: usize = vbufPtr + ((i0 * GFX_VERTEX_STRIDE) as usize);
  let vp1: usize = vbufPtr + ((i1 * GFX_VERTEX_STRIDE) as usize);
  let vp2: usize = vbufPtr + ((i2 * GFX_VERTEX_STRIDE) as usize);

  // Load MVP matrix (column-major)
  let m00: f32 = load<f32>(uboPtr);
  let m10: f32 = load<f32>(uboPtr + 4);
  let m20: f32 = load<f32>(uboPtr + 8);
  let m30: f32 = load<f32>(uboPtr + 12);
  let m01: f32 = load<f32>(uboPtr + 16);
  let m11: f32 = load<f32>(uboPtr + 20);
  let m21: f32 = load<f32>(uboPtr + 24);
  let m31: f32 = load<f32>(uboPtr + 28);
  let m02: f32 = load<f32>(uboPtr + 32);
  let m12: f32 = load<f32>(uboPtr + 36);
  let m22: f32 = load<f32>(uboPtr + 40);
  let m32: f32 = load<f32>(uboPtr + 44);
  let m03: f32 = load<f32>(uboPtr + 48);
  let m13: f32 = load<f32>(uboPtr + 52);
  let m23: f32 = load<f32>(uboPtr + 56);
  let m33: f32 = load<f32>(uboPtr + 60);

  let x0: f32 = load<f32>(vp0);
  let y0: f32 = load<f32>(vp0 + 4);
  let z0: f32 = load<f32>(vp0 + 8);
  let cw0: f32 = m30 * x0 + m31 * y0 + m32 * z0 + m33;

  let x1: f32 = load<f32>(vp1);
  let y1: f32 = load<f32>(vp1 + 4);
  let z1: f32 = load<f32>(vp1 + 8);
  let cw1: f32 = m30 * x1 + m31 * y1 + m32 * z1 + m33;

  let x2: f32 = load<f32>(vp2);
  let y2: f32 = load<f32>(vp2 + 4);
  let z2: f32 = load<f32>(vp2 + 8);
  let cw2: f32 = m30 * x2 + m31 * y2 + m32 * z2 + m33;

  let minW: f32 = 0.0001 as f32;
  if (cw0 <= minW || cw1 <= minW || cw2 <= minW) return;

  let invW0: f32 = (1.0 as f32) / cw0;
  let invW1: f32 = (1.0 as f32) / cw1;
  let invW2: f32 = (1.0 as f32) / cw2;

  let ndcX0: f32 = (m00 * x0 + m01 * y0 + m02 * z0 + m03) * invW0;
  let ndcY0: f32 = (m10 * x0 + m11 * y0 + m12 * z0 + m13) * invW0;
  let ndcZ0: f32 = (m20 * x0 + m21 * y0 + m22 * z0 + m23) * invW0;

  let ndcX1: f32 = (m00 * x1 + m01 * y1 + m02 * z1 + m03) * invW1;
  let ndcY1: f32 = (m10 * x1 + m11 * y1 + m12 * z1 + m13) * invW1;
  let ndcZ1: f32 = (m20 * x1 + m21 * y1 + m22 * z1 + m23) * invW1;

  let ndcX2: f32 = (m00 * x2 + m01 * y2 + m02 * z2 + m03) * invW2;
  let ndcY2: f32 = (m10 * x2 + m11 * y2 + m12 * z2 + m13) * invW2;
  let ndcZ2: f32 = (m20 * x2 + m21 * y2 + m22 * z2 + m23) * invW2;

  let vxf: f32 = vpX as f32;
  let vyf: f32 = vpY as f32;
  let vwf: f32 = vpW as f32;
  let vhf: f32 = vpH as f32;
  let half: f32 = 0.5 as f32;

  let sx0: f32 = vxf + (ndcX0 * half + half) * vwf;
  let sy0: f32 = vyf + (half - ndcY0 * half) * vhf;
  let sx1: f32 = vxf + (ndcX1 * half + half) * vwf;
  let sy1: f32 = vyf + (half - ndcY1 * half) * vhf;
  let sx2: f32 = vxf + (ndcX2 * half + half) * vwf;
  let sy2: f32 = vyf + (half - ndcY2 * half) * vhf;

  let area2: f32 = (sx1 - sx0) * (sy2 - sy0) - (sy1 - sy0) * (sx2 - sx0);
  if (pipe.cull == GFX_CULL_BACK) {
    // CCW in Y-up NDC maps to negative area2 in Y-down screen coordinates.
    if (area2 >= (-1.0e-5 as f32)) return;
  } else {
    if (area2 > (-1.0e-5 as f32) && area2 < (1.0e-5 as f32)) return;
  }

  let sign: f32 = area2 < (0.0 as f32) ? (-1.0 as f32) : (1.0 as f32);
  let invAbsArea: f32 = (1.0 as f32) / (area2 * sign);

  let minXf: f32 = minF32(sx0, minF32(sx1, sx2));
  let maxXf: f32 = maxF32(sx0, maxF32(sx1, sx2));
  let minYf: f32 = minF32(sy0, minF32(sy1, sy2));
  let maxYf: f32 = maxF32(sy0, maxF32(sy1, sy2));

  let minX: i32 = floorToI32(minXf);
  let maxX: i32 = ceilToI32(maxXf);
  let minY: i32 = floorToI32(minYf);
  let maxY: i32 = ceilToI32(maxYf);

  let clipMinX: i32 = vpX > 0 ? vpX : 0;
  let clipMinY: i32 = vpY > 0 ? vpY : 0;
  let clipMaxX: i32 = vpX + vpW - 1;
  if (clipMaxX >= dev.width) clipMaxX = dev.width - 1;
  let clipMaxY: i32 = vpY + vpH - 1;
  if (clipMaxY >= dev.height) clipMaxY = dev.height - 1;

  if (minX < clipMinX) minX = clipMinX;
  if (minY < clipMinY) minY = clipMinY;
  if (maxX > clipMaxX) maxX = clipMaxX;
  if (maxY > clipMaxY) maxY = clipMaxY;
  if (minX > maxX || minY > maxY) return;

  // Vertex attributes
  let nx0: f32 = load<f32>(vp0 + 12);
  let ny0: f32 = load<f32>(vp0 + 16);
  let nz0: f32 = load<f32>(vp0 + 20);
  let r0: f32 = load<f32>(vp0 + 24);
  let g0: f32 = load<f32>(vp0 + 28);
  let b0: f32 = load<f32>(vp0 + 32);
  let a0: f32 = load<f32>(vp0 + 36);
  let u0: f32 = load<f32>(vp0 + 40);
  let v0: f32 = load<f32>(vp0 + 44);

  let nx1: f32 = load<f32>(vp1 + 12);
  let ny1: f32 = load<f32>(vp1 + 16);
  let nz1: f32 = load<f32>(vp1 + 20);
  let r1: f32 = load<f32>(vp1 + 24);
  let g1: f32 = load<f32>(vp1 + 28);
  let b1: f32 = load<f32>(vp1 + 32);
  let a1: f32 = load<f32>(vp1 + 36);
  let u1: f32 = load<f32>(vp1 + 40);
  let v1: f32 = load<f32>(vp1 + 44);

  let nx2: f32 = load<f32>(vp2 + 12);
  let ny2: f32 = load<f32>(vp2 + 16);
  let nz2: f32 = load<f32>(vp2 + 20);
  let r2: f32 = load<f32>(vp2 + 24);
  let g2: f32 = load<f32>(vp2 + 28);
  let b2: f32 = load<f32>(vp2 + 32);
  let a2: f32 = load<f32>(vp2 + 36);
  let u2: f32 = load<f32>(vp2 + 40);
  let v2: f32 = load<f32>(vp2 + 44);

  let texDataPtr: usize = 0;
  let texW: i32 = 0;
  let texH: i32 = 0;
  let texFmt: i32 = 0;
  let texLinear: i32 = 0;
  let texHasMipmap: i32 = 0;
  if (curTexPtr != 0) {
    let tex: GfxTexture = changetype<GfxTexture>(curTexPtr);
    if (tex.dataPtr != 0 && tex.width > 0 && tex.height > 0) {
      texDataPtr = tex.dataPtr;
      texW = tex.width;
      texH = tex.height;
      texFmt = tex.format & 15;
      texLinear = (tex.format & GFX_TEX_FILTER_LINEAR) != 0 ? 1 : 0;
      texHasMipmap = (tex.format & GFX_TEX_MIPMAP) != 0 && tex.width >= 2 && tex.height >= 2 ? 1 : 0;
    }
  }

  // Optional directional light from uniform buffer bytes 64..79
  let lx: f32 = 0.57735026 as f32;
  let ly: f32 = 0.57735026 as f32;
  let lz: f32 = 0.57735026 as f32;
  let ambient: f32 = 0.25 as f32;
  if (uboLen >= 80) {
    let rawLx: f32 = load<f32>(uboPtr + 64);
    let rawLy: f32 = load<f32>(uboPtr + 68);
    let rawLz: f32 = load<f32>(uboPtr + 72);
    ambient = load<f32>(uboPtr + 76);
    let lLen: f32 = sqrtF32(rawLx * rawLx + rawLy * rawLy + rawLz * rawLz);
    if (lLen > (1.0e-5 as f32)) {
      let invL: f32 = (1.0 as f32) / lLen;
      lx = rawLx * invL;
      ly = rawLy * invL;
      lz = rawLz * invL;
    }
  }

  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  let normMin: f32 = 0.01 as f32;
  let useDepth: i32 = (pipe.depthTest & 1) != 0 ? 1 : 0;
  let useMsaa: i32 = (pipe.depthTest & GFX_MSAA_4X) != 0 ? 1 : 0;
  let subOff0: f32 = 0.25 as f32;
  let subOff1: f32 = 0.75 as f32;

  for (let py: i32 = minY; py <= maxY; py += 1) {
    let pcy: f32 = (py as f32) + half;
    for (let px: i32 = minX; px <= maxX; px += 1) {
      let covCount: i32 = 0;
      let w0: f32 = zero;
      let w1: f32 = zero;
      let w2: f32 = zero;

      if (useMsaa != 0) {
        let sumE0: f32 = zero;
        let sumE1: f32 = zero;
        let sumE2: f32 = zero;
        for (let si: i32 = 0; si < 4; si += 1) {
          let ox: f32 = (si & 1) == 0 ? subOff0 : subOff1;
          let oy: f32 = (si & 2) == 0 ? subOff0 : subOff1;
          let sx: f32 = (px as f32) + ox;
          let sy: f32 = (py as f32) + oy;
          let se0: f32 = ((sx2 - sx1) * (sy - sy1) - (sy2 - sy1) * (sx - sx1)) * sign;
          let se1: f32 = ((sx0 - sx2) * (sy - sy2) - (sy0 - sy2) * (sx - sx2)) * sign;
          let se2: f32 = ((sx1 - sx0) * (sy - sy0) - (sy1 - sy0) * (sx - sx0)) * sign;
          if (se0 >= zero && se1 >= zero && se2 >= zero) {
            covCount += 1;
            sumE0 = sumE0 + se0;
            sumE1 = sumE1 + se1;
            sumE2 = sumE2 + se2;
          }
        }
        if (covCount == 0) continue;
        let invCovScale: f32 = invAbsArea / (covCount as f32);
        w0 = sumE0 * invCovScale;
        w1 = sumE1 * invCovScale;
        w2 = sumE2 * invCovScale;
      } else {
        let pcx: f32 = (px as f32) + half;
        let e0: f32 = ((sx2 - sx1) * (pcy - sy1) - (sy2 - sy1) * (pcx - sx1)) * sign;
        if (e0 < zero) continue;
        let e1: f32 = ((sx0 - sx2) * (pcy - sy2) - (sy0 - sy2) * (pcx - sx2)) * sign;
        if (e1 < zero) continue;
        let e2: f32 = ((sx1 - sx0) * (pcy - sy0) - (sy1 - sy0) * (pcx - sx0)) * sign;
        if (e2 < zero) continue;
        covCount = 4;
        w0 = e0 * invAbsArea;
        w1 = e1 * invAbsArea;
        w2 = e2 * invAbsArea;
      }

      let pz: f32 = w0 * ndcZ0 + w1 * ndcZ1 + w2 * ndcZ2;
      if (pz < zero || pz > one) continue;

      let pIdx: i32 = py * dev.width + px;
      let pOff: usize = (pIdx * 4) as usize;
      if (useDepth != 0) {
        if (pz >= load<f32>(dev.depthPtr + pOff)) continue;
      }

      let cr: f32 = w0 * r0 + w1 * r1 + w2 * r2;
      let cg: f32 = w0 * g0 + w1 * g1 + w2 * g2;
      let cb: f32 = w0 * b0 + w1 * b1 + w2 * b2;
      let ca: f32 = w0 * a0 + w1 * a1 + w2 * a2;

      if (texDataPtr != 0) {
        let u: f32 = w0 * u0 + w1 * u1 + w2 * u2;
        let v: f32 = w0 * v0 + w1 * v1 + w2 * v2;
        let f255: f32 = 255.0 as f32;
        let tr: f32 = one;
        let tg: f32 = one;
        let tb: f32 = one;
        let ta: f32 = one;
        if (texLinear != 0) {
          let fx: f32 = u * (texW as f32) - half;
          let fy: f32 = v * (texH as f32) - half;
          let ix0: i32 = floorToI32(fx);
          let iy0: i32 = floorToI32(fy);
          let wx: f32 = fx - (ix0 as f32);
          let wy: f32 = fy - (iy0 as f32);
          let x0c: i32 = clampCoord(ix0, texW);
          let x1c: i32 = clampCoord(ix0 + 1, texW);
          let y0c: i32 = clampCoord(iy0, texH);
          let y1c: i32 = clampCoord(iy0 + 1, texH);
          let c00: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, x0c, y0c);
          let c10: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, x1c, y0c);
          let c01: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, x0c, y1c);
          let c11: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, x1c, y1c);
          let omx: f32 = one - wx;
          let omy: f32 = one - wy;
          let w00: f32 = omx * omy;
          let w10: f32 = wx * omy;
          let w01: f32 = omx * wy;
          let w11: f32 = wx * wy;
          ta = ((((c00 >> 24) & 255) as f32) * w00 + (((c10 >> 24) & 255) as f32) * w10 + (((c01 >> 24) & 255) as f32) * w01 + (((c11 >> 24) & 255) as f32) * w11) / f255;
          if (texFmt != GFX_FMT_ALPHA8) {
            tr = (((c00 & 255) as f32) * w00 + ((c10 & 255) as f32) * w10 + ((c01 & 255) as f32) * w01 + ((c11 & 255) as f32) * w11) / f255;
            tg = ((((c00 >> 8) & 255) as f32) * w00 + (((c10 >> 8) & 255) as f32) * w10 + (((c01 >> 8) & 255) as f32) * w01 + (((c11 >> 8) & 255) as f32) * w11) / f255;
            tb = ((((c00 >> 16) & 255) as f32) * w00 + (((c10 >> 16) & 255) as f32) * w10 + (((c01 >> 16) & 255) as f32) * w01 + (((c11 >> 16) & 255) as f32) * w11) / f255;
          }
        } else {
          let tx: i32 = clampCoord(floorToI32(u * (texW as f32)), texW);
          let ty: i32 = clampCoord(floorToI32(v * (texH as f32)), texH);
          let c: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, tx, ty);
          ta = (((c >> 24) & 255) as f32) / f255;
          if (texFmt == GFX_FMT_RGBA8 || texFmt == GFX_FMT_BGRA8) {
            tr = ((c & 255) as f32) / f255;
            tg = (((c >> 8) & 255) as f32) / f255;
            tb = (((c >> 16) & 255) as f32) / f255;
          }
        }
        if (texHasMipmap != 0) {
          let mipW: i32 = texW >> 1;
          let mipH: i32 = texH >> 1;
          let mx: i32 = clampCoord(floorToI32(u * (mipW as f32)), mipW);
          let my: i32 = clampCoord(floorToI32(v * (mipH as f32)), mipH);
          let bx0: i32 = clampCoord(mx * 2, texW);
          let bx1: i32 = clampCoord(mx * 2 + 1, texW);
          let by0: i32 = clampCoord(my * 2, texH);
          let by1: i32 = clampCoord(my * 2 + 1, texH);
          let m00: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, bx0, by0);
          let m10: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, bx1, by0);
          let m01: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, bx0, by1);
          let m11: i32 = loadTexelPackedRgba8(texDataPtr, texW, texFmt, bx1, by1);
          let inv1020: f32 = subOff0 / f255;
          let ma: f32 = ((((m00 >> 24) & 255) + ((m10 >> 24) & 255) + ((m01 >> 24) & 255) + ((m11 >> 24) & 255)) as f32) * inv1020;
          ta = ta * subOff1 + ma * subOff0;
          if (texFmt != GFX_FMT_ALPHA8) {
            let mr: f32 = (((m00 & 255) + (m10 & 255) + (m01 & 255) + (m11 & 255)) as f32) * inv1020;
            let mg: f32 = ((((m00 >> 8) & 255) + ((m10 >> 8) & 255) + ((m01 >> 8) & 255) + ((m11 >> 8) & 255)) as f32) * inv1020;
            let mb: f32 = ((((m00 >> 16) & 255) + ((m10 >> 16) & 255) + ((m01 >> 16) & 255) + ((m11 >> 16) & 255)) as f32) * inv1020;
            tr = tr * subOff1 + mr * subOff0;
            tg = tg * subOff1 + mg * subOff0;
            tb = tb * subOff1 + mb * subOff0;
          }
        }
        if (texFmt == GFX_FMT_ALPHA8) {
          ca = ca * ta;
        } else if (texFmt == GFX_FMT_RGBA8 || texFmt == GFX_FMT_BGRA8) {
          cr = cr * tr;
          cg = cg * tg;
          cb = cb * tb;
          ca = ca * ta;
        }
      }

      let nx: f32 = w0 * nx0 + w1 * nx1 + w2 * nx2;
      let ny: f32 = w0 * ny0 + w1 * ny1 + w2 * ny2;
      let nz: f32 = w0 * nz0 + w1 * nz1 + w2 * nz2;
      let nLen: f32 = sqrtF32(nx * nx + ny * ny + nz * nz);
      if (nLen > normMin) {
        let invN: f32 = (1.0 as f32) / nLen;
        let ndotl: f32 = (nx * invN) * lx + (ny * invN) * ly + (nz * invN) * lz;
        let diff: f32 = ndotl > zero ? ndotl : zero;
        let lit: f32 = clampF32(ambient + diff * (one - ambient), zero, one);
        cr = cr * lit;
        cg = cg * lit;
        cb = cb * lit;
      }

      let colorAddr: usize = dev.colorPtr + pOff;
      let packed: i32 = 0;
      if (covCount < 4) {
        let coverage: f32 = (covCount as f32) * subOff0;
        let effAlpha: f32 = pipe.blend == GFX_BLEND_ALPHA ? ca * coverage : coverage;
        packed = blendPixelRgba8(load<i32>(colorAddr), cr, cg, cb, effAlpha);
      } else if (pipe.blend == GFX_BLEND_ALPHA) {
        packed = blendPixelRgba8(load<i32>(colorAddr), cr, cg, cb, ca);
      } else {
        packed = packRgba8(cr, cg, cb, ca);
      }
      store<i32>(colorAddr, packed);
      if (useDepth != 0 && covCount == 4) {
        store<f32>(dev.depthPtr + pOff, pz);
      }
    }
  }
}

function rasterizeLine(
  dev: GfxDevice,
  vpX: i32,
  vpY: i32,
  vpW: i32,
  vpH: i32,
  pipe: GfxPipeline,
  vbufPtr: usize,
  uboPtr: usize,
  i0: i32,
  i1: i32
): void {
  if (i0 < 0 || i1 < 0 || vpW <= 0 || vpH <= 0) return;
  let vp0: usize = vbufPtr + ((i0 * GFX_VERTEX_STRIDE) as usize);
  let vp1: usize = vbufPtr + ((i1 * GFX_VERTEX_STRIDE) as usize);

  let m00: f32 = load<f32>(uboPtr);
  let m10: f32 = load<f32>(uboPtr + 4);
  let m20: f32 = load<f32>(uboPtr + 8);
  let m30: f32 = load<f32>(uboPtr + 12);
  let m01: f32 = load<f32>(uboPtr + 16);
  let m11: f32 = load<f32>(uboPtr + 20);
  let m21: f32 = load<f32>(uboPtr + 24);
  let m31: f32 = load<f32>(uboPtr + 28);
  let m02: f32 = load<f32>(uboPtr + 32);
  let m12: f32 = load<f32>(uboPtr + 36);
  let m22: f32 = load<f32>(uboPtr + 40);
  let m32: f32 = load<f32>(uboPtr + 44);
  let m03: f32 = load<f32>(uboPtr + 48);
  let m13: f32 = load<f32>(uboPtr + 52);
  let m23: f32 = load<f32>(uboPtr + 56);
  let m33: f32 = load<f32>(uboPtr + 60);

  let px0: f32 = load<f32>(vp0);
  let py0: f32 = load<f32>(vp0 + 4);
  let pz0: f32 = load<f32>(vp0 + 8);
  let cw0: f32 = m30 * px0 + m31 * py0 + m32 * pz0 + m33;

  let px1: f32 = load<f32>(vp1);
  let py1: f32 = load<f32>(vp1 + 4);
  let pz1: f32 = load<f32>(vp1 + 8);
  let cw1: f32 = m30 * px1 + m31 * py1 + m32 * pz1 + m33;

  let minW: f32 = 0.0001 as f32;
  if (cw0 <= minW || cw1 <= minW) return;

  let invW0: f32 = (1.0 as f32) / cw0;
  let invW1: f32 = (1.0 as f32) / cw1;
  let ndcX0: f32 = (m00 * px0 + m01 * py0 + m02 * pz0 + m03) * invW0;
  let ndcY0: f32 = (m10 * px0 + m11 * py0 + m12 * pz0 + m13) * invW0;
  let ndcZ0: f32 = (m20 * px0 + m21 * py0 + m22 * pz0 + m23) * invW0;

  let ndcX1: f32 = (m00 * px1 + m01 * py1 + m02 * pz1 + m03) * invW1;
  let ndcY1: f32 = (m10 * px1 + m11 * py1 + m12 * pz1 + m13) * invW1;
  let ndcZ1: f32 = (m20 * px1 + m21 * py1 + m22 * pz1 + m23) * invW1;

  let vxf: f32 = vpX as f32;
  let vyf: f32 = vpY as f32;
  let vwf: f32 = vpW as f32;
  let vhf: f32 = vpH as f32;
  let half: f32 = 0.5 as f32;

  let x0: i32 = floorToI32(vxf + (ndcX0 * half + half) * vwf);
  let y0: i32 = floorToI32(vyf + (half - ndcY0 * half) * vhf);
  let x1: i32 = floorToI32(vxf + (ndcX1 * half + half) * vwf);
  let y1: i32 = floorToI32(vyf + (half - ndcY1 * half) * vhf);

  // Clamp far out-of-bounds endpoints to avoid excessive offscreen Bresenham stepping
  let boundW: i32 = dev.width * 4;
  let boundH: i32 = dev.height * 4;
  if (
    (x0 < -boundW && x1 < -boundW) ||
    (x0 > boundW && x1 > boundW) ||
    (y0 < -boundH && y1 < -boundH) ||
    (y0 > boundH && y1 > boundH)
  ) {
    return;
  }

  let r0: f32 = load<f32>(vp0 + 24);
  let g0: f32 = load<f32>(vp0 + 28);
  let b0: f32 = load<f32>(vp0 + 32);
  let a0: f32 = load<f32>(vp0 + 36);
  let r1: f32 = load<f32>(vp1 + 24);
  let g1: f32 = load<f32>(vp1 + 28);
  let b1: f32 = load<f32>(vp1 + 32);
  let a1: f32 = load<f32>(vp1 + 36);

  let dx: i32 = x1 >= x0 ? x1 - x0 : x0 - x1;
  let dy: i32 = y1 >= y0 ? y0 - y1 : y1 - y0; // negative abs(dy)
  let sx: i32 = x0 < x1 ? 1 : -1;
  let sy: i32 = y0 < y1 ? 1 : -1;
  let err: i32 = dx + dy;
  let totalSteps: i32 = dx > -dy ? dx : -dy;
  let maxSteps: i32 = (dev.width + dev.height) * 8;
  let step: i32 = 0;

  let curX: i32 = x0;
  let curY: i32 = y0;
  while (step <= maxSteps) {
    let t: f32 = totalSteps > 0 ? (step as f32) / (totalSteps as f32) : (0.0 as f32);
    let omt: f32 = (1.0 as f32) - t;
    let cz: f32 = ndcZ0 * omt + ndcZ1 * t;
    if (curX >= vpX && curX < vpX + vpW && curY >= vpY && curY < vpY + vpH) {
      writePixel(
        dev,
        curX,
        curY,
        cz,
        r0 * omt + r1 * t,
        g0 * omt + g1 * t,
        b0 * omt + b1 * t,
        a0 * omt + a1 * t,
        pipe.blend,
        pipe.depthTest
      );
    }
    if (curX == x1 && curY == y1) break;
    let e2: i32 = err * 2;
    if (e2 >= dy) {
      err += dy;
      curX += sx;
    }
    if (e2 <= dx) {
      err += dx;
      curY += sy;
    }
    step += 1;
  }
}

function drawVerticesRange(
  dev: GfxDevice,
  vpX: i32,
  vpY: i32,
  vpW: i32,
  vpH: i32,
  pipe: GfxPipeline,
  curVbufPtr: usize,
  curUboPtr: usize,
  curUboLen: i32,
  curTexPtr: usize,
  vertCount: i32,
  firstVert: i32
): void {
  if (pipe.topology == GFX_TOPO_TRIANGLES) {
    for (let i: i32 = 0; i + 2 < vertCount; i += 3) {
      rasterizeTriangle(
        dev,
        vpX,
        vpY,
        vpW,
        vpH,
        pipe,
        curVbufPtr,
        curUboPtr,
        curUboLen,
        curTexPtr,
        firstVert + i,
        firstVert + i + 1,
        firstVert + i + 2
      );
    }
  } else if (pipe.topology == GFX_TOPO_LINES) {
    for (let i: i32 = 0; i + 1 < vertCount; i += 2) {
      rasterizeLine(dev, vpX, vpY, vpW, vpH, pipe, curVbufPtr, curUboPtr, firstVert + i, firstVert + i + 1);
    }
  }
}

function drawIndexedVerticesRange(
  dev: GfxDevice,
  vpX: i32,
  vpY: i32,
  vpW: i32,
  vpH: i32,
  pipe: GfxPipeline,
  curVbufPtr: usize,
  curIbufPtr: usize,
  curUboPtr: usize,
  curUboLen: i32,
  curTexPtr: usize,
  idxCount: i32,
  firstIdx: i32,
  vertOffset: i32
): void {
  if (pipe.topology == GFX_TOPO_TRIANGLES) {
    for (let i: i32 = 0; i + 2 < idxCount; i += 3) {
      let idx0: i32 = load<i32>(curIbufPtr + (((firstIdx + i) * 4) as usize)) + vertOffset;
      let idx1: i32 = load<i32>(curIbufPtr + (((firstIdx + i + 1) * 4) as usize)) + vertOffset;
      let idx2: i32 = load<i32>(curIbufPtr + (((firstIdx + i + 2) * 4) as usize)) + vertOffset;
      rasterizeTriangle(
        dev,
        vpX,
        vpY,
        vpW,
        vpH,
        pipe,
        curVbufPtr,
        curUboPtr,
        curUboLen,
        curTexPtr,
        idx0,
        idx1,
        idx2
      );
    }
  } else if (pipe.topology == GFX_TOPO_LINES) {
    for (let i: i32 = 0; i + 1 < idxCount; i += 2) {
      let idx0: i32 = load<i32>(curIbufPtr + (((firstIdx + i) * 4) as usize)) + vertOffset;
      let idx1: i32 = load<i32>(curIbufPtr + (((firstIdx + i + 1) * 4) as usize)) + vertOffset;
      rasterizeLine(dev, vpX, vpY, vpW, vpH, pipe, curVbufPtr, curUboPtr, idx0, idx1);
    }
  }
}

export fn gfxSoftSubmit(devPtr: usize, encPtr: usize): void {
  if (devPtr == 0 || encPtr == 0) return;
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  let enc: GfxEncoder = changetype<GfxEncoder>(encPtr);
  let mainWidth: i32 = dev.width;
  let mainHeight: i32 = dev.height;
  let mainColorPtr: usize = dev.colorPtr;
  let mainDepthPtr: usize = dev.depthPtr;

  let rtDepthCap: i32 = dev.texCount > 0 ? dev.texCount + 1 : 2;
  let usizeBytes: i32 = sizeof(usize) as i32;
  let rtDepthPtrs: usize = stdAlloc(rtDepthCap * usizeBytes);
  for (let ri: i32 = 0; ri < rtDepthCap; ri += 1) {
    store<usize>(rtDepthPtrs + ((ri * usizeBytes) as usize), 0);
  }

  let curPipePtr: usize = 0;
  let curVbufPtr: usize = 0;
  let curIbufPtr: usize = 0;
  let curUboPtr: usize = 0;
  let curUboLen: i32 = 0;
  let curTexPtr: usize = 0;
  let curShaderId: i32 = 0;
  let vpX: i32 = 0;
  let vpY: i32 = 0;
  let vpW: i32 = dev.width;
  let vpH: i32 = dev.height;

  for (let ci: i32 = 0; ci < enc.cmdCount; ci += 1) {
    let cmd: usize = enc.cmdPtr + ((ci * 24) as usize);
    let op: i32 = load<i32>(cmd);
    let a0: i32 = load<i32>(cmd + 4);
    let a1: i32 = load<i32>(cmd + 8);
    let a2: i32 = load<i32>(cmd + 12);
    let a3: i32 = load<i32>(cmd + 16);

    if (op == GFX_CMD_BEGIN_PASS) {
      let clearDepth: f32 = load<f32>(cmd + 8);
      vpX = 0;
      vpY = 0;
      vpW = dev.width;
      vpH = dev.height;
      let passPixels: i32 = dev.width * dev.height;
      for (let p: i32 = 0; p < passPixels; p += 1) {
        let off: usize = (p * 4) as usize;
        store<i32>(dev.colorPtr + off, a0);
        store<f32>(dev.depthPtr + off, clearDepth);
      }
    } else if (op == GFX_CMD_SET_RENDER_TARGET) {
      if (a0 <= 0) {
        dev.width = mainWidth;
        dev.height = mainHeight;
        dev.colorPtr = mainColorPtr;
        dev.depthPtr = mainDepthPtr;
      } else {
        let rtPtr: usize = gfxDeviceGetTexture(devPtr, a0);
        if (rtPtr != 0) {
          let rtTex: GfxTexture = changetype<GfxTexture>(rtPtr);
          let rtFmt: i32 = rtTex.format & 15;
          if ((rtFmt == GFX_FMT_RGBA8 || rtFmt == GFX_FMT_BGRA8) && rtTex.dataPtr != 0 && rtTex.width > 0 && rtTex.height > 0) {
            let rtPixels: i32 = rtTex.width * rtTex.height;
            let rtDepthPtr: usize = 0;
            let slotOff: usize = (a0 * usizeBytes) as usize;
            if (a0 < rtDepthCap) {
              rtDepthPtr = load<usize>(rtDepthPtrs + slotOff);
            }
            if (rtDepthPtr == 0) {
              rtDepthPtr = stdAlloc(rtPixels * 4);
              let oneZ: f32 = 1.0 as f32;
              for (let dp: i32 = 0; dp < rtPixels; dp += 1) {
                store<f32>(rtDepthPtr + ((dp * 4) as usize), oneZ);
              }
              if (a0 < rtDepthCap) {
                store<usize>(rtDepthPtrs + slotOff, rtDepthPtr);
              }
            }
            dev.width = rtTex.width;
            dev.height = rtTex.height;
            dev.colorPtr = rtTex.dataPtr;
            dev.depthPtr = rtDepthPtr;
          }
        }
      }
      vpX = 0;
      vpY = 0;
      vpW = dev.width;
      vpH = dev.height;
    } else if (op == GFX_CMD_SET_PIPELINE) {
      curPipePtr = gfxDeviceGetPipeline(devPtr, a0);
    } else if (op == GFX_CMD_SET_VBUF) {
      let bPtr: usize = gfxDeviceGetBuffer(devPtr, a0);
      if (bPtr != 0) {
        let b: GfxBuffer = changetype<GfxBuffer>(bPtr);
        curVbufPtr = b.dataPtr + (a1 as usize);
      } else {
        curVbufPtr = 0;
      }
    } else if (op == GFX_CMD_SET_IBUF) {
      let bPtr: usize = gfxDeviceGetBuffer(devPtr, a0);
      if (bPtr != 0) {
        let b: GfxBuffer = changetype<GfxBuffer>(bPtr);
        curIbufPtr = b.dataPtr + (a1 as usize);
      } else {
        curIbufPtr = 0;
      }
    } else if (op == GFX_CMD_SET_UNIFORM) {
      let bPtr: usize = gfxDeviceGetBuffer(devPtr, a0);
      if (bPtr != 0) {
        let b: GfxBuffer = changetype<GfxBuffer>(bPtr);
        curUboPtr = b.dataPtr + (a1 as usize);
        curUboLen = a2;
      } else {
        curUboPtr = 0;
        curUboLen = 0;
      }
    } else if (op == GFX_CMD_SET_TEXTURE) {
      curTexPtr = a0 == 0 ? 0 : gfxDeviceGetTexture(devPtr, a0);
    } else if (op == GFX_CMD_SET_TEXTURE_SLOT) {
      if (a0 == 0) {
        curTexPtr = a1 == 0 ? 0 : gfxDeviceGetTexture(devPtr, a1);
      }
    } else if (op == GFX_CMD_SET_VIEWPORT) {
      let vx: i32 = a0 < 0 ? 0 : (a0 > dev.width ? dev.width : a0);
      let vy: i32 = a1 < 0 ? 0 : (a1 > dev.height ? dev.height : a1);
      let vw: i32 = a2 < 0 ? 0 : a2;
      let vh: i32 = a3 < 0 ? 0 : a3;
      if (vx + vw > dev.width) vw = dev.width - vx;
      if (vy + vh > dev.height) vh = dev.height - vy;
      vpX = vx;
      vpY = vy;
      vpW = vw;
      vpH = vh;
    } else if (op == GFX_CMD_SET_SHADER) {
      curShaderId = a0;
    } else if (op == GFX_CMD_DRAW) {
      if (curPipePtr != 0 && curVbufPtr != 0 && curUboPtr != 0) {
        let pipe: GfxPipeline = changetype<GfxPipeline>(curPipePtr);
        drawVerticesRange(dev, vpX, vpY, vpW, vpH, pipe, curVbufPtr, curUboPtr, curUboLen, curTexPtr, a0, a1);
      }
    } else if (op == GFX_CMD_DRAW_INSTANCED) {
      if (curPipePtr != 0 && curVbufPtr != 0 && curUboPtr != 0) {
        let pipe: GfxPipeline = changetype<GfxPipeline>(curPipePtr);
        let vertCount: i32 = a0;
        let instanceCount: i32 = a1;
        let firstVert: i32 = a2;
        for (let inst: i32 = 0; inst < instanceCount; inst += 1) {
          drawVerticesRange(dev, vpX, vpY, vpW, vpH, pipe, curVbufPtr, curUboPtr, curUboLen, curTexPtr, vertCount, firstVert);
        }
      }
    } else if (op == GFX_CMD_DRAW_INDEXED) {
      if (curPipePtr != 0 && curVbufPtr != 0 && curIbufPtr != 0 && curUboPtr != 0) {
        let pipe: GfxPipeline = changetype<GfxPipeline>(curPipePtr);
        drawIndexedVerticesRange(dev, vpX, vpY, vpW, vpH, pipe, curVbufPtr, curIbufPtr, curUboPtr, curUboLen, curTexPtr, a0, a1, a2);
      }
    } else if (op == GFX_CMD_DRAW_INDEXED_INSTANCED) {
      if (curPipePtr != 0 && curVbufPtr != 0 && curIbufPtr != 0 && curUboPtr != 0) {
        let pipe: GfxPipeline = changetype<GfxPipeline>(curPipePtr);
        let idxCount: i32 = a0;
        let instanceCount: i32 = a1;
        let firstIdx: i32 = a2;
        for (let inst: i32 = 0; inst < instanceCount; inst += 1) {
          drawIndexedVerticesRange(dev, vpX, vpY, vpW, vpH, pipe, curVbufPtr, curIbufPtr, curUboPtr, curUboLen, curTexPtr, idxCount, firstIdx, 0);
        }
      }
    } else if (op == GFX_CMD_END_PASS) {
      // Pass complete
    }
  }

  dev.width = mainWidth;
  dev.height = mainHeight;
  dev.colorPtr = mainColorPtr;
  dev.depthPtr = mainDepthPtr;
}

export fn gfxSoftGetPixel(devPtr: usize, x: i32, y: i32): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  if (x < 0 || y < 0 || x >= dev.width || y >= dev.height) return 0;
  let off: usize = ((y * dev.width + x) * 4) as usize;
  return load<i32>(dev.colorPtr + off);
}

export fn gfxSoftReadPickId(devPtr: usize, px: i32, py: i32): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  if (dev.colorPtr == 0 || px < 0 || py < 0 || px >= dev.width || py >= dev.height) return 0;
  let off: usize = ((py * dev.width + px) * 4) as usize;
  let r: i32 = load<u8>(dev.colorPtr + off) as i32;
  let g: i32 = load<u8>(dev.colorPtr + off + 1) as i32;
  let b: i32 = load<u8>(dev.colorPtr + off + 2) as i32;
  return r | (g << 8) | (b << 16);
}

export fn gfxSoftCountNonBgPixels(devPtr: usize, bgRgba8: i32): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  let total: i32 = dev.width * dev.height;
  let count: i32 = 0;
  for (let i: i32 = 0; i < total; i += 1) {
    if (load<i32>(dev.colorPtr + ((i * 4) as usize)) != bgRgba8) {
      count += 1;
    }
  }
  return count;
}

export fn gfxSoftChecksum(devPtr: usize): i32 {
  if (devPtr == 0) return 0;
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  let total: i32 = dev.width * dev.height;
  let hash: u32 = 2166136261 as u32;
  let prime: u32 = 16777619 as u32;
  for (let i: i32 = 0; i < total; i += 1) {
    let px: u32 = load<i32>(dev.colorPtr + ((i * 4) as usize)) as u32;
    hash = (hash ^ px) * prime;
  }
  return hash as i32;
}

export fn gfxSoftBlitToLfb(
  devPtr: usize,
  fbPtr: usize,
  fbStridePixels: i32,
  isBgra: i32
): void {
  if (devPtr == 0 || fbPtr == 0) return;
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);
  let stride: i32 = fbStridePixels > 0 ? fbStridePixels : dev.width;
  for (let y: i32 = 0; y < dev.height; y += 1) {
    let srcRow: usize = dev.colorPtr + ((y * dev.width * 4) as usize);
    let dstRow: usize = fbPtr + ((y * stride * 4) as usize);
    for (let x: i32 = 0; x < dev.width; x += 1) {
      let off: usize = (x * 4) as usize;
      let px: i32 = load<i32>(srcRow + off);
      if (isBgra != 0) {
        let r: i32 = px & 255;
        let b: i32 = (px >> 16) & 255;
        let ga: i32 = px & -16711936; // 0xFF00FF00
        px = ga | (r << 16) | b;
      }
      volatileStore<i32>(dstRow + off, px);
    }
  }
}
