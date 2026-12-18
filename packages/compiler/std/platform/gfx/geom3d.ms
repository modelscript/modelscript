// SPDX-License-Identifier: AGPL-3.0-or-later
// Procedural 3D Plant & Engineering Mesh Primitives returning GfxMesh pointers.

import { stdAlloc } from "../../alloc/arena";
import { MATH_PI, cosF32, sinF32, sqrtF32 } from "../../math/elementary";
import { GfxMesh } from "./gfx3d";
import {
  GFX_BUF_INDEX,
  GFX_BUF_VERTEX,
  GFX_VERTEX_STRIDE,
  gfxBufferDataPtr,
  gfxCreateBuffer,
  gfxWriteVertex,
} from "./rhi";

struct GeomBuilder {
  vPtr: usize;
  vCount: i32;
  vCap: i32;
  iPtr: usize;
  iCount: i32;
  iCap: i32;
}

function gbCopyBytes(dst: usize, src: usize, bytes: i32): void {
  for (let i: i32 = 0; i < bytes; i += 1) {
    let off: usize = i as usize;
    store<u8>(dst + off, load<u8>(src + off));
  }
}

function gbCreate(initVerts: i32, initIndices: i32): GeomBuilder {
  let vc: i32 = initVerts if initVerts > 16 else 64;
  let ic: i32 = initIndices if initIndices > 16 else 128;
  let bp: usize = stdAlloc(sizeof(GeomBuilder));
  let gb: GeomBuilder = (bp as GeomBuilder);
  gb.vCap = vc;
  gb.vCount = 0;
  gb.vPtr = stdAlloc(vc * GFX_VERTEX_STRIDE);
  gb.iCap = ic;
  gb.iCount = 0;
  gb.iPtr = stdAlloc(ic * 4);
  return gb;
}

function gbEnsureVerts(gb: GeomBuilder, extra: i32): void {
  let need: i32 = gb.vCount + extra;
  if (need <= gb.vCap) return;
  let nc: i32 = gb.vCap * 2;
  while (nc < need) nc = nc * 2;
  let np: usize = stdAlloc(nc * GFX_VERTEX_STRIDE);
  gbCopyBytes(np, gb.vPtr, gb.vCount * GFX_VERTEX_STRIDE);
  gb.vPtr = np;
  gb.vCap = nc;
}

function gbEnsureIndices(gb: GeomBuilder, extra: i32): void {
  let need: i32 = gb.iCount + extra;
  if (need <= gb.iCap) return;
  let nc: i32 = gb.iCap * 2;
  while (nc < need) nc = nc * 2;
  let np: usize = stdAlloc(nc * 4);
  gbCopyBytes(np, gb.iPtr, gb.iCount * 4);
  gb.iPtr = np;
  gb.iCap = nc;
}

function gbAddVertex(
  gb: GeomBuilder,
  px: f32,
  py: f32,
  pz: f32,
  nx: f32,
  ny: f32,
  nz: f32,
  r: f32,
  g: f32,
  b: f32,
  u: f32,
  v: f32
): i32 {
  gbEnsureVerts(gb, 1);
  let idx: i32 = gb.vCount;
  gb.vCount = idx + 1;
  gfxWriteVertex(gb.vPtr, idx, px, py, pz, nx, ny, nz, r, g, b, 1.0f32, u, v);
  return idx;
}

function gbAddTri(gb: GeomBuilder, i0: i32, i1: i32, i2: i32): void {
  gbEnsureIndices(gb, 3);
  let base: i32 = gb.iCount;
  gb.iCount = base + 3;
  store<i32>(gb.iPtr + ((base * 4) as usize), i0);
  store<i32>(gb.iPtr + (((base + 1) * 4) as usize), i1);
  store<i32>(gb.iPtr + (((base + 2) * 4) as usize), i2);
}

function gbAddQuad(gb: GeomBuilder, i0: i32, i1: i32, i2: i32, i3: i32): void {
  gbAddTri(gb, i0, i1, i2);
  gbAddTri(gb, i0, i2, i3);
}

function gbFinalize(devPtr: usize, gb: GeomBuilder): usize {
  if (devPtr == 0) return 0;
  let meshPtr: usize = stdAlloc(sizeof(GfxMesh));
  let mesh: GfxMesh = (meshPtr as GfxMesh);
  mesh.vertexCount = gb.vCount;
  mesh.indexCount = gb.iCount;
  let vBytes: i32 = gb.vCount * GFX_VERTEX_STRIDE;
  let iBytes: i32 = gb.iCount * 4;
  mesh.vbufId = gfxCreateBuffer(devPtr, GFX_BUF_VERTEX, vBytes);
  mesh.ibufId = gfxCreateBuffer(devPtr, GFX_BUF_INDEX, iBytes);
  let dstV: usize = gfxBufferDataPtr(devPtr, mesh.vbufId);
  let dstI: usize = gfxBufferDataPtr(devPtr, mesh.ibufId);
  if (dstV != 0 && vBytes > 0) gbCopyBytes(dstV, gb.vPtr, vBytes);
  if (dstI != 0 && iBytes > 0) gbCopyBytes(dstI, gb.iPtr, iBytes);
  return meshPtr;
}

function gbAddOrientedFace(
  gb: GeomBuilder,
  cx: f32,
  cy: f32,
  cz: f32,
  ax: f32,
  ay: f32,
  az: f32,
  bx: f32,
  by: f32,
  bz: f32,
  nx: f32,
  ny: f32,
  nz: f32,
  ha: f32,
  hb: f32,
  dn: f32,
  r: f32,
  g: f32,
  bCol: f32
): void {
  let fx: f32 = cx + nx * dn;
  let fy: f32 = cy + ny * dn;
  let fz: f32 = cz + nz * dn;
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;

  let v0: i32 = gbAddVertex(
    gb,
    fx - ax * ha - bx * hb,
    fy - ay * ha - by * hb,
    fz - az * ha - bz * hb,
    nx,
    ny,
    nz,
    r,
    g,
    bCol,
    zero,
    zero
  );
  let v1: i32 = gbAddVertex(
    gb,
    fx + ax * ha - bx * hb,
    fy + ay * ha - by * hb,
    fz + az * ha - bz * hb,
    nx,
    ny,
    nz,
    r,
    g,
    bCol,
    one,
    zero
  );
  let v2: i32 = gbAddVertex(
    gb,
    fx + ax * ha + bx * hb,
    fy + ay * ha + by * hb,
    fz + az * ha + bz * hb,
    nx,
    ny,
    nz,
    r,
    g,
    bCol,
    one,
    one
  );
  let v3: i32 = gbAddVertex(
    gb,
    fx - ax * ha + bx * hb,
    fy - ay * ha + by * hb,
    fz - az * ha + bz * hb,
    nx,
    ny,
    nz,
    r,
    g,
    bCol,
    zero,
    one
  );
  gbAddQuad(gb, v0, v1, v2, v3);
}

function gbAddOrientedBox(
  gb: GeomBuilder,
  cx: f32,
  cy: f32,
  cz: f32,
  ux: f32,
  uy: f32,
  uz: f32,
  vx: f32,
  vy: f32,
  vz: f32,
  wx: f32,
  wy: f32,
  wz: f32,
  hx: f32,
  hy: f32,
  hz: f32,
  r: f32,
  g: f32,
  bCol: f32
): void {
  gbAddOrientedFace(gb, cx, cy, cz, ux, uy, uz, vx, vy, vz, wx, wy, wz, hx, hy, hz, r, g, bCol);
  gbAddOrientedFace(gb, cx, cy, cz, -ux, -uy, -uz, vx, vy, vz, -wx, -wy, -wz, hx, hy, hz, r, g, bCol);
  gbAddOrientedFace(gb, cx, cy, cz, vx, vy, vz, wx, wy, wz, ux, uy, uz, hy, hz, hx, r, g, bCol);
  gbAddOrientedFace(gb, cx, cy, cz, -vx, -vy, -vz, wx, wy, wz, -ux, -uy, -uz, hy, hz, hx, r, g, bCol);
  gbAddOrientedFace(gb, cx, cy, cz, wx, wy, wz, ux, uy, uz, vx, vy, vz, hz, hx, hy, r, g, bCol);
  gbAddOrientedFace(gb, cx, cy, cz, -wx, -wy, -wz, ux, uy, uz, -vx, -vy, -vz, hz, hx, hy, r, g, bCol);
}

function gbAddBox(
  gb: GeomBuilder,
  cx: f32,
  cy: f32,
  cz: f32,
  sx: f32,
  sy: f32,
  sz: f32,
  r: f32,
  g: f32,
  bCol: f32
): void {
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;
  let half: f32 = 0.5f32;
  gbAddOrientedBox(
    gb,
    cx,
    cy,
    cz,
    one,
    zero,
    zero,
    zero,
    one,
    zero,
    zero,
    zero,
    one,
    sx * half,
    sy * half,
    sz * half,
    r,
    g,
    bCol
  );
}

function computeOrthoBasis(
  tx: f32,
  ty: f32,
  tz: f32,
  outBuf: usize
): void {
  let ax: f32 = -tx if tx < (0.0f32) else tx;
  let ay: f32 = -ty if ty < (0.0f32) else ty;
  let rx: f32 = (0.0f32) if ay < (0.9f32) else (1.0f32);
  let ry: f32 = (1.0f32) if ay < (0.9f32) else (0.0f32);
  let rz: f32 = 0.0f32;
  if (ax > (0.9f32) && ay >= (0.9f32)) {
    rx = 0.0f32;
    ry = 0.0f32;
    rz = 1.0f32;
  }

  // U = normalize(ref x T)
  let ux: f32 = ry * tz - rz * ty;
  let uy: f32 = rz * tx - rx * tz;
  let uz: f32 = rx * ty - ry * tx;
  let uLen: f32 = sqrtF32(ux * ux + uy * uy + uz * uz);
  if (uLen > (1.0e-6 as f32)) {
    let inv: f32 = (1.0f32) / uLen;
    ux = ux * inv;
    uy = uy * inv;
    uz = uz * inv;
  } else {
    ux = 1.0f32;
    uy = 0.0f32;
    uz = 0.0f32;
  }

  // V = T x U
  let vx: f32 = ty * uz - tz * uy;
  let vy: f32 = tz * ux - tx * uz;
  let vz: f32 = tx * uy - ty * ux;

  store<f32>(outBuf + 0, ux);
  store<f32>(outBuf + 4, uy);
  store<f32>(outBuf + 8, uz);
  store<f32>(outBuf + 12, vx);
  store<f32>(outBuf + 16, vy);
  store<f32>(outBuf + 20, vz);
}

function gbAddCylinderAxis(
  gb: GeomBuilder,
  p0x: f32,
  p0y: f32,
  p0z: f32,
  p1x: f32,
  p1y: f32,
  p1z: f32,
  rad0: f32,
  rad1: f32,
  segsIn: i32,
  r: f32,
  g: f32,
  bCol: f32
): void {
  let segs: i32 = segsIn if segsIn >= 3 else 3;
  let dx: f32 = p1x - p0x;
  let dy: f32 = p1y - p0y;
  let dz: f32 = p1z - p0z;
  let len: f32 = sqrtF32(dx * dx + dy * dy + dz * dz);
  let tx: f32 = 0.0f32;
  let ty: f32 = 1.0f32;
  let tz: f32 = 0.0f32;
  if (len > (1.0e-6 as f32)) {
    let inv: f32 = (1.0f32) / len;
    tx = dx * inv;
    ty = dy * inv;
    tz = dz * inv;
  }

  let basis: usize = stdAlloc(24);
  computeOrthoBasis(tx, ty, tz, basis);
  let ux: f32 = load<f32>(basis + 0);
  let uy: f32 = load<f32>(basis + 4);
  let uz: f32 = load<f32>(basis + 8);
  let vx: f32 = load<f32>(basis + 12);
  let vy: f32 = load<f32>(basis + 16);
  let vz: f32 = load<f32>(basis + 20);

  let twoPi: f64 = 2.0 * MATH_PI;
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;
  let sideBase: i32 = gb.vCount;

  for (let i: i32 = 0; i <= segs; i += 1) {
    let uCoord: f32 = (i as f32) / (segs as f32);
    let ang: f32 = ((uCoord as f64) * twoPi) as f32;
    let c: f32 = cosF32(ang);
    let s: f32 = sinF32(ang);
    let nx: f32 = ux * c + vx * s;
    let ny: f32 = uy * c + vy * s;
    let nz: f32 = uz * c + vz * s;

    gbAddVertex(
      gb,
      p0x + nx * rad0,
      p0y + ny * rad0,
      p0z + nz * rad0,
      nx,
      ny,
      nz,
      r,
      g,
      bCol,
      uCoord,
      zero
    );
    gbAddVertex(
      gb,
      p1x + nx * rad1,
      p1y + ny * rad1,
      p1z + nz * rad1,
      nx,
      ny,
      nz,
      r,
      g,
      bCol,
      uCoord,
      one
    );
  }

  for (let i: i32 = 0; i < segs; i += 1) {
    let b0: i32 = sideBase + i * 2;
    let b1: i32 = b0 + 2;
    let t0: i32 = b0 + 1;
    let t1: i32 = b1 + 1;
    gbAddQuad(gb, b0, b1, t1, t0);
  }

  // Bottom cap (-T normal)
  if (rad0 > (1.0e-6 as f32)) {
    let cBot: i32 = gbAddVertex(gb, p0x, p0y, p0z, -tx, -ty, -tz, r, g, bCol, 0.5f32, 0.5f32);
    let ringBot: i32 = gb.vCount;
    for (let i: i32 = 0; i <= segs; i += 1) {
      let uCoord: f32 = (i as f32) / (segs as f32);
      let ang: f32 = ((uCoord as f64) * twoPi) as f32;
      let c: f32 = cosF32(ang);
      let s: f32 = sinF32(ang);
      let rx: f32 = ux * c + vx * s;
      let ry: f32 = uy * c + vy * s;
      let rz: f32 = uz * c + vz * s;
      gbAddVertex(
        gb,
        p0x + rx * rad0,
        p0y + ry * rad0,
        p0z + rz * rad0,
        -tx,
        -ty,
        -tz,
        r,
        g,
        bCol,
        (0.5f32) + c * (0.5f32),
        (0.5f32) + s * (0.5f32)
      );
    }
    for (let i: i32 = 0; i < segs; i += 1) {
      gbAddTri(gb, cBot, ringBot + i + 1, ringBot + i);
    }
  }

  // Top cap (+T normal)
  if (rad1 > (1.0e-6 as f32)) {
    let cTop: i32 = gbAddVertex(gb, p1x, p1y, p1z, tx, ty, tz, r, g, bCol, 0.5f32, 0.5f32);
    let ringTop: i32 = gb.vCount;
    for (let i: i32 = 0; i <= segs; i += 1) {
      let uCoord: f32 = (i as f32) / (segs as f32);
      let ang: f32 = ((uCoord as f64) * twoPi) as f32;
      let c: f32 = cosF32(ang);
      let s: f32 = sinF32(ang);
      let rx: f32 = ux * c + vx * s;
      let ry: f32 = uy * c + vy * s;
      let rz: f32 = uz * c + vz * s;
      gbAddVertex(
        gb,
        p1x + rx * rad1,
        p1y + ry * rad1,
        p1z + rz * rad1,
        tx,
        ty,
        tz,
        r,
        g,
        bCol,
        (0.5f32) + c * (0.5f32),
        (0.5f32) + s * (0.5f32)
      );
    }
    for (let i: i32 = 0; i < segs; i += 1) {
      gbAddTri(gb, cTop, ringTop + i, ringTop + i + 1);
    }
  }
}

function gbAddRingCollar(
  gb: GeomBuilder,
  cx: f32,
  cy: f32,
  cz: f32,
  ax: f32,
  ay: f32,
  az: f32,
  rad: f32,
  thickness: f32,
  segs: i32,
  r: f32,
  g: f32,
  bCol: f32
): void {
  let halfT: f32 = thickness * (0.5f32);
  gbAddCylinderAxis(
    gb,
    cx - ax * halfT,
    cy - ay * halfT,
    cz - az * halfT,
    cx + ax * halfT,
    cy + ay * halfT,
    cz + az * halfT,
    rad,
    rad,
    segs,
    r,
    g,
    bCol
  );
}

function gbAddTorusRing(
  gb: GeomBuilder,
  cx: f32,
  cy: f32,
  cz: f32,
  ux: f32,
  uy: f32,
  uz: f32,
  vx: f32,
  vy: f32,
  vz: f32,
  tx: f32,
  ty: f32,
  tz: f32,
  majorR: f32,
  minorR: f32,
  majorSegs: i32,
  minorSegs: i32,
  r: f32,
  g: f32,
  bCol: f32
): void {
  let twoPi: f64 = 2.0 * MATH_PI;
  let baseVert: i32 = gb.vCount;
  let stride: i32 = minorSegs + 1;

  for (let i: i32 = 0; i <= majorSegs; i += 1) {
    let uCoord: f32 = (i as f32) / (majorSegs as f32);
    let phi: f32 = ((uCoord as f64) * twoPi) as f32;
    let cp: f32 = cosF32(phi);
    let sp: f32 = sinF32(phi);
    let rx: f32 = ux * cp + vx * sp;
    let ry: f32 = uy * cp + vy * sp;
    let rz: f32 = uz * cp + vz * sp;

    for (let j: i32 = 0; j <= minorSegs; j += 1) {
      let vCoord: f32 = (j as f32) / (minorSegs as f32);
      let theta: f32 = ((vCoord as f64) * twoPi) as f32;
      let ct: f32 = cosF32(theta);
      let st: f32 = sinF32(theta);
      let nx: f32 = rx * ct + tx * st;
      let ny: f32 = ry * ct + ty * st;
      let nz: f32 = rz * ct + tz * st;
      let px: f32 = cx + rx * majorR + nx * minorR;
      let py: f32 = cy + ry * majorR + ny * minorR;
      let pz: f32 = cz + rz * majorR + nz * minorR;
      gbAddVertex(gb, px, py, pz, nx, ny, nz, r, g, bCol, uCoord, vCoord);
    }
  }

  for (let i: i32 = 0; i < majorSegs; i += 1) {
    for (let j: i32 = 0; j < minorSegs; j += 1) {
      let a: i32 = baseVert + i * stride + j;
      let b: i32 = baseVert + (i + 1) * stride + j;
      let c: i32 = b + 1;
      let d: i32 = a + 1;
      gbAddQuad(gb, a, b, c, d);
    }
  }
}

export function geomCreateCylinder(
  devPtr: usize,
  radius: f32,
  height: f32,
  segments: i32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0) return 0;
  let segs: i32 = segments if segments >= 3 else 8;
  let rad: f32 = radius if radius > (1.0e-5 as f32) else (0.5f32);
  let h: f32 = height if height > (1.0e-5 as f32) else (1.0f32);
  let hh: f32 = h * (0.5f32);
  let zero: f32 = 0.0f32;

  let gb: GeomBuilder = gbCreate((segs + 1) * 4 + 2, segs * 12);
  gbAddCylinderAxis(gb, zero, -hh, zero, zero, hh, zero, rad, rad, segs, r, g, b);
  return gbFinalize(devPtr, gb);
}

export function geomCreatePipePolyline(
  devPtr: usize,
  ptsPtr: usize,
  ptCount: i32,
  radius: f32,
  segments: i32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0 || ptsPtr == 0 || ptCount < 2) return 0;
  let segs: i32 = segments if segments >= 3 else 8;
  let rad: f32 = radius if radius > (1.0e-5 as f32) else (0.1f32);
  let flangeRad: f32 = rad * (1.38f32);
  let flangeThick: f32 = rad * (0.45f32);
  let rf: f32 = r * (0.85f32);
  let gf: f32 = g * (0.85f32);
  let bf: f32 = b * (0.85f32);

  let gb: GeomBuilder = gbCreate(ptCount * segs * 6, ptCount * segs * 18);

  for (let i: i32 = 0; i < ptCount - 1; i += 1) {
    let p0Off: usize = (i * 12) as usize;
    let p1Off: usize = ((i + 1) * 12) as usize;
    let x0: f32 = load<f32>(ptsPtr + p0Off);
    let y0: f32 = load<f32>(ptsPtr + p0Off + 4);
    let z0: f32 = load<f32>(ptsPtr + p0Off + 8);
    let x1: f32 = load<f32>(ptsPtr + p1Off);
    let y1: f32 = load<f32>(ptsPtr + p1Off + 4);
    let z1: f32 = load<f32>(ptsPtr + p1Off + 8);

    let dx: f32 = x1 - x0;
    let dy: f32 = y1 - y0;
    let dz: f32 = z1 - z0;
    let len: f32 = sqrtF32(dx * dx + dy * dy + dz * dz);
    if (len <= (1.0e-6 as f32)) continue;

    let inv: f32 = (1.0f32) / len;
    let ax: f32 = dx * inv;
    let ay: f32 = dy * inv;
    let az: f32 = dz * inv;

    gbAddCylinderAxis(gb, x0, y0, z0, x1, y1, z1, rad, rad, segs, r, g, b);

    // Flanged ring at segment start and end joints
    gbAddRingCollar(gb, x0, y0, z0, ax, ay, az, flangeRad, flangeThick, segs, rf, gf, bf);
    if (i == ptCount - 2) {
      gbAddRingCollar(gb, x1, y1, z1, ax, ay, az, flangeRad, flangeThick, segs, rf, gf, bf);
    }
  }

  if (gb.vCount == 0) {
    let px: f32 = load<f32>(ptsPtr);
    let py: f32 = load<f32>(ptsPtr + 4);
    let pz: f32 = load<f32>(ptsPtr + 8);
    gbAddRingCollar(gb, px, py, pz, 0.0f32, 1.0f32, 0.0f32, flangeRad, flangeThick, segs, r, g, b);
  }

  return gbFinalize(devPtr, gb);
}

export function geomCreateRibbedTank(
  devPtr: usize,
  radius: f32,
  height: f32,
  segments: i32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0) return 0;
  let segs: i32 = segments if segments >= 3 else 16;
  let rad: f32 = radius if radius > (1.0e-5 as f32) else (1.0f32);
  let h: f32 = height if height > (1.0e-5 as f32) else (2.0f32);
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;

  let gb: GeomBuilder = gbCreate(segs * 24, segs * 72);

  // Main tank shell from y = 0 to y = h * 0.88
  let shellH: f32 = h * (0.88f32);
  gbAddCylinderAxis(gb, zero, zero, zero, zero, shellH, zero, rad, rad, segs, r, g, b);

  // Conical roof from y = shellH to y = h
  gbAddCylinderAxis(
    gb,
    zero,
    shellH,
    zero,
    zero,
    h,
    zero,
    rad * (1.02f32),
    rad * (0.18f32),
    segs,
    r * (0.92f32),
    g * (0.92f32),
    b * (0.92f32)
  );

  // Base skirt and 4 circumferential ribs
  let ribRad: f32 = rad * (1.07f32);
  let ribThick: f32 = h * (0.045f32);
  let rr: f32 = r * (0.82f32);
  let rg: f32 = g * (0.82f32);
  let rb: f32 = b * (0.82f32);

  gbAddRingCollar(gb, zero, ribThick * (0.5f32), zero, zero, one, zero, ribRad, ribThick, segs, rr, rg, rb);
  for (let k: i32 = 1; k <= 4; k += 1) {
    let frac: f32 = (k as f32) * (0.2f32);
    gbAddRingCollar(gb, zero, shellH * frac, zero, zero, one, zero, ribRad, ribThick, segs, rr, rg, rb);
  }

  return gbFinalize(devPtr, gb);
}

export function geomCreateOpenBasin(
  devPtr: usize,
  width: f32,
  depth: f32,
  height: f32,
  wallThick: f32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0) return 0;
  let w: f32 = width if width > (0.01f32) else (2.0f32);
  let d: f32 = depth if depth > (0.01f32) else (2.0f32);
  let h: f32 = height if height > (0.01f32) else (1.0f32);
  let minSpan: f32 = w if w < d else d;
  let maxThick: f32 = minSpan * (0.4f32);
  let t: f32 = wallThick if wallThick > (0.005f32) else (0.1f32);
  if (t > maxThick) t = maxThick;
  let floorT: f32 = t if t < h * (0.45f32) else h * (0.45f32);
  let wallH: f32 = h - floorT;
  let wallCy: f32 = floorT + wallH * (0.5f32);
  let zero: f32 = 0.0f32;

  let gb: GeomBuilder = gbCreate(120, 180);

  // Floor slab
  gbAddBox(gb, zero, floorT * (0.5f32), zero, w, floorT, d, r * (0.9f32), g * (0.9f32), b * (0.9f32));

  // Front (+Z) and Back (-Z) walls
  let zOff: f32 = d * (0.5f32) - t * (0.5f32);
  gbAddBox(gb, zero, wallCy, zOff, w, wallH, t, r, g, b);
  gbAddBox(gb, zero, wallCy, -zOff, w, wallH, t, r, g, b);

  // Left (-X) and Right (+X) walls spanning inner depth
  let innerD: f32 = d - t * (2.0f32);
  if (innerD < (0.005f32)) innerD = 0.005f32;
  let xOff: f32 = w * (0.5f32) - t * (0.5f32);
  gbAddBox(gb, xOff, wallCy, zero, t, wallH, innerD, r * (0.95f32), g * (0.95f32), b * (0.95f32));
  gbAddBox(gb, -xOff, wallCy, zero, t, wallH, innerD, r * (0.95f32), g * (0.95f32), b * (0.95f32));

  return gbFinalize(devPtr, gb);
}

export function geomCreateFlangedPump(
  devPtr: usize,
  scale: f32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0) return 0;
  let s: f32 = scale if scale > (1.0e-4 as f32) else (1.0f32);
  let segs: i32 = 16;
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;

  let gb: GeomBuilder = gbCreate(380, 960);

  // Base skid plate
  gbAddBox(
    gb,
    zero,
    s * (0.06f32),
    zero,
    s * (1.4f32),
    s * (0.12f32),
    s * (0.72f32),
    r * (0.55f32),
    g * (0.55f32),
    b * (0.55f32)
  );

  let cy: f32 = s * (0.45f32);

  // Electric motor body (X from -0.60 to -0.05)
  gbAddCylinderAxis(
    gb,
    -s * (0.60f32),
    cy,
    zero,
    -s * (0.05f32),
    cy,
    zero,
    s * (0.24f32),
    s * (0.24f32),
    segs,
    r * (0.75f32),
    g * (0.78f32),
    b * (0.85f32)
  );
  // Motor cooling end-bell
  gbAddCylinderAxis(
    gb,
    -s * (0.68f32),
    cy,
    zero,
    -s * (0.60f32),
    cy,
    zero,
    s * (0.18f32),
    s * (0.24f32),
    segs,
    r * (0.65f32),
    g * (0.65f32),
    b * (0.70f32)
  );

  // Shaft coupling
  gbAddCylinderAxis(
    gb,
    -s * (0.05f32),
    cy,
    zero,
    s * (0.18f32),
    cy,
    zero,
    s * (0.10f32),
    s * (0.10f32),
    segs,
    0.75f32,
    0.75f32,
    0.78f32
  );

  // Volute casing (disk centered around x = 0.30*s)
  gbAddCylinderAxis(
    gb,
    s * (0.18f32),
    cy,
    zero,
    s * (0.42f32),
    cy,
    zero,
    s * (0.33f32),
    s * (0.33f32),
    segs,
    r,
    g,
    b
  );

  // Axial suction nozzle + flange (+X end)
  gbAddCylinderAxis(
    gb,
    s * (0.42f32),
    cy,
    zero,
    s * (0.66f32),
    cy,
    zero,
    s * (0.14f32),
    s * (0.14f32),
    segs,
    r * (0.9f32),
    g * (0.9f32),
    b * (0.9f32)
  );
  gbAddRingCollar(
    gb,
    s * (0.66f32),
    cy,
    zero,
    one,
    zero,
    zero,
    s * (0.22f32),
    s * (0.05f32),
    segs,
    r * (0.8f32),
    g * (0.8f32),
    b * (0.8f32)
  );

  // Vertical discharge nozzle + flange (+Y top of volute)
  gbAddCylinderAxis(
    gb,
    s * (0.30f32),
    cy + s * (0.20f32),
    zero,
    s * (0.30f32),
    cy + s * (0.56f32),
    zero,
    s * (0.12f32),
    s * (0.12f32),
    segs,
    r * (0.9f32),
    g * (0.9f32),
    b * (0.9f32)
  );
  gbAddRingCollar(
    gb,
    s * (0.30f32),
    cy + s * (0.56f32),
    zero,
    zero,
    one,
    zero,
    s * (0.20f32),
    s * (0.05f32),
    segs,
    r * (0.8f32),
    g * (0.8f32),
    b * (0.8f32)
  );

  return gbFinalize(devPtr, gb);
}

export function geomCreateHandwheelValve(
  devPtr: usize,
  diameter: f32,
  wheelAngleDeg: f32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0) return 0;
  let d: f32 = diameter if diameter > (1.0e-4 as f32) else (1.0f32);
  let pipeRad: f32 = d * (0.20f32);
  let segs: i32 = 16;
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;

  let gb: GeomBuilder = gbCreate(480, 1400);

  // Horizontal valve pipe body along X
  let halfLen: f32 = d * (0.50f32);
  gbAddCylinderAxis(gb, -halfLen, zero, zero, halfLen, zero, zero, pipeRad, pipeRad, segs, r, g, b);

  // Left and right end flanges
  gbAddRingCollar(gb, -halfLen, zero, zero, one, zero, zero, pipeRad * (1.55f32), d * (0.06f32), segs, r * (0.85f32), g * (0.85f32), b * (0.85f32));
  gbAddRingCollar(gb, halfLen, zero, zero, one, zero, zero, pipeRad * (1.55f32), d * (0.06f32), segs, r * (0.85f32), g * (0.85f32), b * (0.85f32));

  // Central bonnet housing
  gbAddCylinderAxis(gb, zero, zero, zero, zero, d * (0.36f32), zero, pipeRad * (1.25f32), pipeRad * (0.85f32), segs, r * (0.92f32), g * (0.92f32), b * (0.92f32));

  // Rising valve stem
  let wheelY: f32 = d * (0.72f32);
  gbAddCylinderAxis(gb, zero, d * (0.32f32), zero, zero, wheelY, zero, d * (0.055f32), d * (0.055f32), 12, 0.78f32, 0.78f32, 0.80f32);

  // Rotated handwheel (rotated around Y axis by wheelAngleDeg)
  let angRad: f32 = ((wheelAngleDeg as f64) * MATH_PI / 180.0) as f32;
  let ca: f32 = cosF32(angRad);
  let sa: f32 = sinF32(angRad);
  let wr: f32 = 0.88f32;
  let wg: f32 = 0.20f32;
  let wb: f32 = 0.16f32;

  // Hub
  gbAddRingCollar(gb, zero, wheelY, zero, zero, one, zero, d * (0.11f32), d * (0.07f32), 12, wr, wg, wb);

  // 4 rotated radial spokes
  let wheelR: f32 = d * (0.42f32);
  let spokeR: f32 = d * (0.032f32);
  for (let k: i32 = 0; k < 4; k += 1) {
    let spAng: f32 = angRad + (((k as f64) * MATH_PI * 0.5) as f32);
    let sx: f32 = cosF32(spAng);
    let sz: f32 = sinF32(spAng);
    gbAddCylinderAxis(
      gb,
      zero,
      wheelY,
      zero,
      sx * wheelR,
      wheelY,
      sz * wheelR,
      spokeR,
      spokeR,
      8,
      wr,
      wg,
      wb
    );
  }

  // Outer rim torus rotated by wheelAngleDeg in XZ plane
  gbAddTorusRing(
    gb,
    zero,
    wheelY,
    zero,
    ca,
    zero,
    sa,
    -sa,
    zero,
    ca,
    zero,
    one,
    zero,
    wheelR,
    d * (0.045f32),
    20,
    8,
    wr,
    wg,
    wb
  );

  return gbFinalize(devPtr, gb);
}

export function geomCreateStairsAndHandrail(
  devPtr: usize,
  width: f32,
  height: f32,
  steps: i32,
  r: f32,
  g: f32,
  b: f32
): usize {
  if (devPtr == 0) return 0;
  let nSteps: i32 = steps if steps >= 1 else 4;
  let w: f32 = width if width > (0.1f32) else (1.0f32);
  let h: f32 = height if height > (0.1f32) else (2.0f32);
  let dy: f32 = h / (nSteps as f32);
  let dz: f32 = dy * (1.2f32);
  let totalRun: f32 = dz * (nSteps as f32);
  let treadThick: f32 = dy * (0.28f32);
  let zero: f32 = 0.0f32;

  let gb: GeomBuilder = gbCreate(nSteps * 32 + 240, nSteps * 60 + 600);

  // Step treads ascending from z=0,y=0 toward z=totalRun,y=h
  for (let i: i32 = 0; i < nSteps; i += 1) {
    let sy: f32 = ((i + 1) as f32) * dy - treadThick * (0.5f32);
    let sz: f32 = ((i as f32) + (0.5f32)) * dz;
    gbAddBox(gb, zero, sy, sz, w, treadThick, dz * (1.04f32), r, g, b);
  }

  // Side stringers + vertical posts + angled handrails on both X edges
  let railH: f32 = (0.95f32);
  let postR: f32 = (0.03f32);
  let sideX: f32 = w * (0.5f32) + postR;
  let rr: f32 = 0.85f32;
  let rg: f32 = 0.68f32;
  let rb: f32 = 0.14f32;

  let slopeLen: f32 = sqrtF32(totalRun * totalRun + h * h);
  let fz: f32 = totalRun / slopeLen;
  let fy: f32 = h / slopeLen;
  // Normal in YZ plane perpendicular to slope (0, fy, fz) -> (0, fz, -fy)
  let ny: f32 = fz;
  let nz: f32 = -fy;

  for (let side: i32 = 0; side < 2; side += 1) {
    let sx: f32 = -sideX if side == 0 else sideX;

    // Angled stringer beam
    gbAddOrientedBox(
      gb,
      sx,
      h * (0.5f32) - dy * (0.25f32),
      totalRun * (0.5f32),
      1.0f32,
      zero,
      zero,
      zero,
      ny,
      nz,
      zero,
      fy,
      fz,
      0.025f32,
      dy * (0.45f32),
      slopeLen * (0.52f32),
      r * (0.78f32),
      g * (0.78f32),
      b * (0.78f32)
    );

    // Bottom, mid, top stanchion posts
    gbAddCylinderAxis(gb, sx, zero, zero, sx, railH, zero, postR, postR, 8, rr, rg, rb);
    gbAddCylinderAxis(
      gb,
      sx,
      h * (0.5f32),
      totalRun * (0.5f32),
      sx,
      h * (0.5f32) + railH,
      totalRun * (0.5f32),
      postR,
      postR,
      8,
      rr,
      rg,
      rb
    );
    gbAddCylinderAxis(gb, sx, h, totalRun, sx, h + railH, totalRun, postR, postR, 8, rr, rg, rb);

    // Top handrail bar and mid-rail bar
    gbAddCylinderAxis(gb, sx, railH, zero, sx, h + railH, totalRun, postR, postR, 8, rr, rg, rb);
    gbAddCylinderAxis(
      gb,
      sx,
      railH * (0.55f32),
      zero,
      sx,
      h + railH * (0.55f32),
      totalRun,
      postR * (0.75f32),
      postR * (0.75f32),
      8,
      rr,
      rg,
      rb
    );
  }

  return gbFinalize(devPtr, gb);
}
