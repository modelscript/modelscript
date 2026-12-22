// SPDX-License-Identifier: AGPL-3.0-or-later
// Array shape descriptors stored in DaeModel SoA tables.
import { String } from "../text/string";
import { StringBuffer } from "../text/string-buffer";
import { DaeModel, daeGrowShapeDims, daeGrowShapes } from "./dae-model";

export function daeShapeNew1D(m: DaeModel, d0: i32): i32 {
  if (d0 <= 0) return 0;
  daeGrowShapes(m);
  daeGrowShapeDims(m, 1);
  let sid: i32 = m.shapeCount;
  let off: i32 = m.shapeDimCount;
  unsafe {
    m.shapeRank[sid] = 1;
    m.shapeDimOff[sid] = off;
    m.shapeDims[off] = d0;
  }
  m.shapeCount = sid + 1;
  m.shapeDimCount = off + 1;
  return sid;
}

export function daeShapeNew2D(m: DaeModel, d0: i32, d1: i32): i32 {
  if (d0 <= 0 || d1 <= 0) return 0;
  daeGrowShapes(m);
  daeGrowShapeDims(m, 2);
  let sid: i32 = m.shapeCount;
  let off: i32 = m.shapeDimCount;
  unsafe {
    m.shapeRank[sid] = 2;
    m.shapeDimOff[sid] = off;
    m.shapeDims[off] = d0;
    m.shapeDims[off + 1] = d1;
  }
  m.shapeCount = sid + 1;
  m.shapeDimCount = off + 2;
  return sid;
}

export function daeShapeNewND(m: DaeModel, rank: i32, dims: i32*): i32 {
  if (rank <= 0 || (dims as usize) == 0) return 0;
  daeGrowShapes(m);
  daeGrowShapeDims(m, rank);
  let sid: i32 = m.shapeCount;
  let off: i32 = m.shapeDimCount;
  unsafe {
    m.shapeRank[sid] = rank;
    m.shapeDimOff[sid] = off;
    for (let i: i32 = 0; i < rank; i += 1) {
      let d: i32 = dims[i];
      m.shapeDims[off + i] = d if d > 0 else 1;
    }
  }
  m.shapeCount = sid + 1;
  m.shapeDimCount = off + rank;
  return sid;
}

export function daeShapeRank(m: DaeModel, shapeId: i32): i32 {
  if (shapeId <= 0 || shapeId >= m.shapeCount) return 0;
  unsafe { return m.shapeRank[shapeId]; }
}

export function daeShapeDim(m: DaeModel, shapeId: i32, axis: i32): i32 {
  if (shapeId <= 0 || shapeId >= m.shapeCount) return 0;
  unsafe {
    let rank: i32 = m.shapeRank[shapeId];
    if (axis < 0 || axis >= rank) return 0;
    let off: i32 = m.shapeDimOff[shapeId];
    return m.shapeDims[off + axis];
  }
}

export function daeShapeNumel(m: DaeModel, shapeId: i32): i32 {
  if (shapeId <= 0 || shapeId >= m.shapeCount) return 1;
  let prod: i32 = 1;
  unsafe {
    let rank: i32 = m.shapeRank[shapeId];
    let off: i32 = m.shapeDimOff[shapeId];
    for (let i: i32 = 0; i < rank; i += 1) {
      prod = prod * m.shapeDims[off + i];
    }
  }
  return prod;
}

export function daeShapeSame(m: DaeModel, a: i32, b: i32): bool {
  if (a == b) return true;
  if (a <= 0 || b <= 0 || a >= m.shapeCount || b >= m.shapeCount) return false;
  unsafe {
    let ra: i32 = m.shapeRank[a];
    let rb: i32 = m.shapeRank[b];
    if (ra != rb) return false;
    let oa: i32 = m.shapeDimOff[a];
    let ob: i32 = m.shapeDimOff[b];
    for (let i: i32 = 0; i < ra; i += 1) {
      if (m.shapeDims[oa + i] != m.shapeDims[ob + i]) return false;
    }
  }
  return true;
}

export function daeShapeFlatIndex2D(m: DaeModel, shapeId: i32, i0: i32, i1: i32): i32 {
  let d1: i32 = daeShapeDim(m, shapeId, 1);
  if (d1 <= 0) return i0;
  return i0 * d1 + i1;
}

export function daeShapeToString(m: DaeModel, shapeId: i32): String {
  if (shapeId <= 0 || shapeId >= m.shapeCount) {
    let sc: String = "";
    return sc;
  }
  let sb: StringBuffer = new StringBuffer(32);
  let lb: String = "[";
  let rb: String = "]";
  let sep: String = ", ";
  sb.append(lb);
  let rank: i32 = daeShapeRank(m, shapeId);
  for (let i: i32 = 0; i < rank; i += 1) {
    if (i > 0) sb.append(sep);
    sb.appendI32(daeShapeDim(m, shapeId, i));
  }
  sb.append(rb);
  return sb.toString();
}
