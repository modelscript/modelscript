// SPDX-License-Identifier: AGPL-3.0-or-later
// N-Dimensional Array Shape & Slice Algebra for Modelica & ModelScript Array Equations.

import { stdAlloc } from "../alloc/arena";

export const MAX_SHAPE_DIMS: i32 = 4;

export enum SliceKind {
  All = 0,
  Range = 1,
  Scalar = 2,
}

export enum ShapeCompat {
  Equal = 0,
  RankMismatch = 1,
  DimMismatch = 2,
  Invalid = 3,
}

export struct Shape {
  ndims: i32;
  d0: i32;
  d1: i32;
  d2: i32;
  d3: i32;

  fn create1(d0: i32): ptr<Shape> {
    return shapeNew1(d0) as ptr<Shape>;
  }

  fn create2(d0: i32, d1: i32): ptr<Shape> {
    return shapeNew2(d0, d1) as ptr<Shape>;
  }

  fn create3(d0: i32, d1: i32, d2: i32): ptr<Shape> {
    return shapeNew3(d0, d1, d2) as ptr<Shape>;
  }

  fn getDim(self: ptr<Shape>, axis: i32): i32 {
    return shapeGetDim(self as usize, axis);
  }

  fn setDim(self: ptr<Shape>, axis: i32, val: i32): void {
    shapeSetDim(self as usize, axis, val);
  }

  fn numel(self: ptr<Shape>): i32 {
    return shapeNumel(self as usize);
  }

  fn equals(self: ptr<Shape>, other: ptr<Shape>): bool {
    return shapeEqual(self as usize, other as usize);
  }

  fn flatIndex(self: ptr<Shape>, i0: i32, i1: i32, i2: i32): i32 {
    return shapeFlatIndex(self as usize, i0, i1, i2);
  }

  fn compatWith(self: ptr<Shape>, other: ptr<Shape>): ShapeCompat {
    if ((self as usize) == 0 || (other as usize) == 0) return ShapeCompat.Invalid;
    if (self.ndims != other.ndims) return ShapeCompat.RankMismatch;
    for (let i: i32 = 0; i < self.ndims; i += 1) {
      if (self.getDim(i) != other.getDim(i)) return ShapeCompat.DimMismatch;
    }
    return ShapeCompat.Equal;
  }
}

export fn shapeNew1(d0: i32): usize {
  let sp: usize = stdAlloc(sizeof(Shape));
  let s: Shape = changetype<Shape>(sp);
  s.ndims = 1;
  s.d0 = d0 > 0 ? d0 : 0;
  return sp;
}

export fn shapeNew2(d0: i32, d1: i32): usize {
  let sp: usize = stdAlloc(sizeof(Shape));
  let s: Shape = changetype<Shape>(sp);
  s.ndims = 2;
  s.d0 = d0 > 0 ? d0 : 0;
  s.d1 = d1 > 0 ? d1 : 0;
  return sp;
}

export fn shapeNew3(d0: i32, d1: i32, d2: i32): usize {
  let sp: usize = stdAlloc(sizeof(Shape));
  let s: Shape = changetype<Shape>(sp);
  s.ndims = 3;
  s.d0 = d0 > 0 ? d0 : 0;
  s.d1 = d1 > 0 ? d1 : 0;
  s.d2 = d2 > 0 ? d2 : 0;
  return sp;
}

export fn shapeGetDim(sp: usize, axis: i32): i32 {
  if (sp == 0 || axis < 0) return 0;
  let s: Shape = changetype<Shape>(sp);
  if (axis >= s.ndims) return 0;
  if (axis == 0) return s.d0;
  if (axis == 1) return s.d1;
  if (axis == 2) return s.d2;
  if (axis == 3) return s.d3;
  return 0;
}

export fn shapeSetDim(sp: usize, axis: i32, val: i32): void {
  if (sp == 0 || axis < 0 || axis >= MAX_SHAPE_DIMS) return;
  let s: Shape = changetype<Shape>(sp);
  if (axis == 0) s.d0 = val;
  else if (axis == 1) s.d1 = val;
  else if (axis == 2) s.d2 = val;
  else if (axis == 3) s.d3 = val;
  if (axis + 1 > s.ndims) s.ndims = axis + 1;
}

export fn shapeNumel(sp: usize): i32 {
  if (sp == 0) return 1;
  let s: Shape = changetype<Shape>(sp);
  if (s.ndims <= 0) return 1;
  let total: i32 = 1;
  for (let i: i32 = 0; i < s.ndims; i += 1) {
    total *= shapeGetDim(sp, i);
  }
  return total;
}

export fn shapeEqual(aPtr: usize, bPtr: usize): bool {
  if (aPtr == bPtr) return true;
  if (aPtr == 0 || bPtr == 0) return false;
  let a: Shape = changetype<Shape>(aPtr);
  let b: Shape = changetype<Shape>(bPtr);
  if (a.ndims != b.ndims) return false;
  for (let i: i32 = 0; i < a.ndims; i += 1) {
    if (shapeGetDim(aPtr, i) != shapeGetDim(bPtr, i)) return false;
  }
  return true;
}

// Modelica 1-based row-major linear offset for up to 3 indices (unused indices ignored when < ndims).
export fn shapeFlatIndex(sp: usize, i0: i32, i1: i32, i2: i32): i32 {
  if (sp == 0) return 0;
  let s: Shape = changetype<Shape>(sp);
  if (s.ndims == 1) return i0;
  if (s.ndims == 2) return i0 * s.d1 + i1;
  if (s.ndims == 3) return (i0 * s.d1 + i1) * s.d2 + i2;
  return i0;
}

export struct SliceSpec {
  isAll: i32;
  isScalar: i32;
  start: i32;
  step: i32;
  stop: i32;

  fn all(): ptr<SliceSpec> {
    return sliceSpecAll() as ptr<SliceSpec>;
  }

  fn range(start: i32, step: i32, stop: i32): ptr<SliceSpec> {
    return sliceSpecRange(start, step, stop) as ptr<SliceSpec>;
  }

  fn scalar(idx: i32): ptr<SliceSpec> {
    return sliceSpecScalar(idx) as ptr<SliceSpec>;
  }

  fn kind(self: ptr<SliceSpec>): SliceKind {
    if ((self as usize) == 0 || self.isAll != 0) return SliceKind.All;
    if (self.isScalar != 0) return SliceKind.Scalar;
    return SliceKind.Range;
  }

  fn count(self: ptr<SliceSpec>, dimSize: i32): i32 {
    return sliceSpecCount(self as usize, dimSize);
  }
}

export fn sliceSpecAll(): usize {
  let p: usize = stdAlloc(sizeof(SliceSpec));
  let s: SliceSpec = changetype<SliceSpec>(p);
  s.isAll = 1;
  s.isScalar = 0;
  s.start = 1;
  s.step = 1;
  s.stop = 0;
  return p;
}

export fn sliceSpecRange(start: i32, step: i32, stop: i32): usize {
  let p: usize = stdAlloc(sizeof(SliceSpec));
  let s: SliceSpec = changetype<SliceSpec>(p);
  s.isAll = 0;
  s.isScalar = 0;
  s.start = start;
  s.step = step != 0 ? step : 1;
  s.stop = stop;
  return p;
}

export fn sliceSpecScalar(idx: i32): usize {
  let p: usize = stdAlloc(sizeof(SliceSpec));
  let s: SliceSpec = changetype<SliceSpec>(p);
  s.isAll = 0;
  s.isScalar = 1;
  s.start = idx;
  s.step = 1;
  s.stop = idx;
  return p;
}

export fn sliceSpecCount(specPtr: usize, dimSize: i32): i32 {
  if (specPtr == 0) return dimSize;
  let s: SliceSpec = changetype<SliceSpec>(specPtr);
  if (s.isAll != 0) return dimSize;
  if (s.isScalar != 0) return 1;
  if (s.step > 0) {
    if (s.stop < s.start) return 0;
    return ((s.stop - s.start) / s.step) + 1;
  }
  if (s.stop > s.start) return 0;
  return ((s.start - s.stop) / (-s.step)) + 1;
}

export struct ShapeChecker {
  errorCount: i32;

  fn create(): ptr<ShapeChecker> {
    let p: usize = stdAlloc(sizeof(ShapeChecker));
    let c: ptr<ShapeChecker> = p as ptr<ShapeChecker>;
    c.errorCount = 0;
    return c;
  }

  fn checkEqual(self: ptr<ShapeChecker>, a: ptr<Shape>, b: ptr<Shape>): ShapeCompat {
    let res: ShapeCompat = a.compatWith(b);
    if (res != ShapeCompat.Equal) self.errorCount += 1;
    return res;
  }

  fn checkMatMul(self: ptr<ShapeChecker>, a: ptr<Shape>, b: ptr<Shape>): bool {
    if ((a as usize) == 0 || (b as usize) == 0 || a.ndims != 2 || b.ndims != 2 || a.d1 != b.d0) {
      self.errorCount += 1;
      return false;
    }
    return true;
  }

  fn checkSliceBounds(self: ptr<ShapeChecker>, shape: ptr<Shape>, axis: i32, spec: ptr<SliceSpec>): bool {
    if ((shape as usize) == 0 || axis < 0 || axis >= shape.ndims) {
      self.errorCount += 1;
      return false;
    }
    if ((spec as usize) == 0 || spec.isAll != 0) return true;
    let dim: i32 = shape.getDim(axis);
    if (spec.isScalar != 0) {
      let ok: bool = spec.start >= 1 && spec.start <= dim;
      if (!ok) self.errorCount += 1;
      return ok;
    }
    let ok: bool = spec.start >= 1 && spec.stop >= 1 && spec.start <= dim && spec.stop <= dim;
    if (!ok) self.errorCount += 1;
    return ok;
  }

  fn errors(self: ptr<ShapeChecker>): i32 {
    if ((self as usize) == 0) return 0;
    return self.errorCount;
  }
}
