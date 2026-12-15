// SPDX-License-Identifier: AGPL-3.0-or-later
// Native ModelScript Hybrid B-Rep + Persistent Topological Naming (TNP) Kernel.
import { alloc } from "../stage0/arena";

export const TNP_ROLE_TOP: i32 = 1;
export const TNP_ROLE_BOTTOM: i32 = 2;
export const TNP_ROLE_SIDE: i32 = 3;
export const TNP_ROLE_FILLET: i32 = 4;

export struct TnpFaceTag {
  featureId: i32;
  role: i32;
  subIndex: i32;
  nx: f64;
  ny: f64;
  nz: f64;
  cx: f64;
  cy: f64;
  cz: f64;
}

export struct BrepBox {
  featureId: i32;
  w: f64;
  h: f64;
  d: f64;
  faces: usize;
  faceCount: i32;
}

@unsafe
export function tnpCreateTag(
  featureId: i32,
  role: i32,
  subIndex: i32,
  nx: f64,
  ny: f64,
  nz: f64,
  cx: f64,
  cy: f64,
  cz: f64,
): usize {
  let ptr: usize = alloc(sizeof(TnpFaceTag) as i32);
  let tag: TnpFaceTag = changetype<TnpFaceTag>(ptr);
  tag.featureId = featureId;
  tag.role = role;
  tag.subIndex = subIndex;
  tag.nx = nx;
  tag.ny = ny;
  tag.nz = nz;
  tag.cx = cx;
  tag.cy = cy;
  tag.cz = cz;
  return ptr;
}

@unsafe
export function brepCreateBox(featureId: i32, w: f64, h: f64, d: f64): usize {
  let boxPtr: usize = alloc(sizeof(BrepBox) as i32);
  let bx: BrepBox = changetype<BrepBox>(boxPtr);
  bx.featureId = featureId;
  bx.w = w;
  bx.h = h;
  bx.d = d;
  let faceStride: usize = sizeof(usize) as usize;
  let facesArr: usize = alloc((6 * (faceStride as i32)));
  let topTag: usize = tnpCreateTag(featureId, TNP_ROLE_TOP, 0, 0.0, 0.0, 1.0, 0.0, 0.0, d * 0.5);
  let botTag: usize = tnpCreateTag(featureId, TNP_ROLE_BOTTOM, 1, 0.0, 0.0, -1.0, 0.0, 0.0, -d * 0.5);
  let f0: usize = tnpCreateTag(featureId, TNP_ROLE_SIDE, 2, 1.0, 0.0, 0.0, w * 0.5, 0.0, 0.0);
  let f1: usize = tnpCreateTag(featureId, TNP_ROLE_SIDE, 3, -1.0, 0.0, 0.0, -w * 0.5, 0.0, 0.0);
  let f2: usize = tnpCreateTag(featureId, TNP_ROLE_SIDE, 4, 0.0, 1.0, 0.0, 0.0, h * 0.5, 0.0);
  let f3: usize = tnpCreateTag(featureId, TNP_ROLE_SIDE, 5, 0.0, -1.0, 0.0, 0.0, -h * 0.5, 0.0);
  store<usize>(facesArr + (0 * faceStride), topTag);
  store<usize>(facesArr + (1 * faceStride), botTag);
  store<usize>(facesArr + (2 * faceStride), f0);
  store<usize>(facesArr + (3 * faceStride), f1);
  store<usize>(facesArr + (4 * faceStride), f2);
  store<usize>(facesArr + (5 * faceStride), f3);
  bx.faces = facesArr;
  bx.faceCount = 6;
  return boxPtr;
}

@unsafe
export function brepOffsetFace(boxPtr: usize, role: i32, delta: f64): f64 {
  let bx: BrepBox = changetype<BrepBox>(boxPtr);
  if (role == TNP_ROLE_TOP || role == TNP_ROLE_BOTTOM) {
    bx.d = bx.d + delta;
    return bx.d;
  }
  bx.w = bx.w + delta;
  return bx.w;
}
