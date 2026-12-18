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

  create1(d0: i32): ptr<Shape> {
    return shapeNew1(d0) as ptr<Shape>;
  }

  create2(d0: i32, d1: i32): ptr<Shape> {
    return shapeNew2(d0, d1) as ptr<Shape>;
  }

  create3(d0: i32, d1: i32, d2: i32): ptr<Shape> {
    return shapeNew3(d0, d1, d2) as ptr<Shape>;
  }

  getDim(axis: i32): i32 {
    return shapeGetDim(this as usize, axis);
  }

  setDim(axis: i32, val: i32): void {
    shapeSetDim(this as usize, axis, val);
  }

  numel(): i32 {
    return shapeNumel(this as usize);
  }

  equals(other: ptr<Shape>): bool {
    return shapeEqual(this as usize, other as usize);
  }

  flatIndex(i0: i32, i1: i32, i2: i32): i32 {
    return shapeFlatIndex(this as usize, i0, i1, i2);
  }

  compatWith(other: ptr<Shape>): ShapeCompat {
    if ((this as usize) == 0 || (other as usize) == 0) return ShapeCompat.Invalid;
    if (this.ndims != other.ndims) return ShapeCompat.RankMismatch;
    for (let i: i32 = 0; i < this.ndims; i += 1) {
      if (this.getDim(i) != other.getDim(i)) return ShapeCompat.DimMismatch;
    }
    return ShapeCompat.Equal;
  }
}

export function shapeNew1(d0: i32): usize {
  let sp: usize = stdAlloc(sizeof(Shape));
  let s: Shape = sp as Shape;
  s.ndims = 1;
  s.d0 = d0 if d0 > 0 else 0;
  return sp;
}

export function shapeNew2(d0: i32, d1: i32): usize {
  let sp: usize = stdAlloc(sizeof(Shape));
  let s: Shape = sp as Shape;
  s.ndims = 2;
  s.d0 = d0 if d0 > 0 else 0;
  s.d1 = d1 if d1 > 0 else 0;
  return sp;
}

export function shapeNew3(d0: i32, d1: i32, d2: i32): usize {
  let sp: usize = stdAlloc(sizeof(Shape));
  let s: Shape = sp as Shape;
  s.ndims = 3;
  s.d0 = d0 if d0 > 0 else 0;
  s.d1 = d1 if d1 > 0 else 0;
  s.d2 = d2 if d2 > 0 else 0;
  return sp;
}

export function shapeGetDim(sp: usize, axis: i32): i32 {
  if (sp == 0 || axis < 0) return 0;
  let s: Shape = sp as Shape;
  if (axis >= s.ndims) return 0;
  if (axis == 0) return s.d0;
  if (axis == 1) return s.d1;
  if (axis == 2) return s.d2;
  if (axis == 3) return s.d3;
  return 0;
}

export function shapeSetDim(sp: usize, axis: i32, val: i32): void {
  if (sp == 0 || axis < 0 || axis >= MAX_SHAPE_DIMS) return;
  let s: Shape = sp as Shape;
  if (axis == 0) s.d0 = val;
  else if (axis == 1) s.d1 = val;
  else if (axis == 2) s.d2 = val;
  else if (axis == 3) s.d3 = val;
  if (axis + 1 > s.ndims) s.ndims = axis + 1;
}

export function shapeNumel(sp: usize): i32 {
  if (sp == 0) return 1;
  let s: Shape = sp as Shape;
  if (s.ndims <= 0) return 1;
  let total: i32 = 1;
  for (let i: i32 = 0; i < s.ndims; i += 1) {
    total *= shapeGetDim(sp, i);
  }
  return total;
}

export function shapeEqual(aPtr: usize, bPtr: usize): bool {
  if (aPtr == bPtr) return true;
  if (aPtr == 0 || bPtr == 0) return false;
  let a: Shape = aPtr as Shape;
  let b: Shape = bPtr as Shape;
  if (a.ndims != b.ndims) return false;
  for (let i: i32 = 0; i < a.ndims; i += 1) {
    if (shapeGetDim(aPtr, i) != shapeGetDim(bPtr, i)) return false;
  }
  return true;
}

// Modelica 1-based row-major linear offset for up to 3 indices (unused indices ignored when < ndims).
export function shapeFlatIndex(sp: usize, i0: i32, i1: i32, i2: i32): i32 {
  if (sp == 0) return 0;
  let s: Shape = sp as Shape;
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

  all(): ptr<SliceSpec> {
    return sliceSpecAll() as ptr<SliceSpec>;
  }

  range(start: i32, step: i32, stop: i32): ptr<SliceSpec> {
    return sliceSpecRange(start, step, stop) as ptr<SliceSpec>;
  }

  scalar(idx: i32): ptr<SliceSpec> {
    return sliceSpecScalar(idx) as ptr<SliceSpec>;
  }

  kind(): SliceKind {
    if ((this as usize) == 0 || this.isAll != 0) return SliceKind.All;
    if (this.isScalar != 0) return SliceKind.Scalar;
    return SliceKind.Range;
  }

  count(dimSize: i32): i32 {
    return sliceSpecCount(this as usize, dimSize);
  }
}

export function sliceSpecAll(): usize {
  let p: usize = stdAlloc(sizeof(SliceSpec));
  let s: SliceSpec = p as SliceSpec;
  s.isAll = 1;
  s.isScalar = 0;
  s.start = 1;
  s.step = 1;
  s.stop = 0;
  return p;
}

export function sliceSpecRange(start: i32, step: i32, stop: i32): usize {
  let p: usize = stdAlloc(sizeof(SliceSpec));
  let s: SliceSpec = p as SliceSpec;
  s.isAll = 0;
  s.isScalar = 0;
  s.start = start;
  s.step = step if step != 0 else 1;
  s.stop = stop;
  return p;
}

export function sliceSpecScalar(idx: i32): usize {
  let p: usize = stdAlloc(sizeof(SliceSpec));
  let s: SliceSpec = p as SliceSpec;
  s.isAll = 0;
  s.isScalar = 1;
  s.start = idx;
  s.step = 1;
  s.stop = idx;
  return p;
}

export function sliceSpecCount(specPtr: usize, dimSize: i32): i32 {
  if (specPtr == 0) return dimSize;
  let s: SliceSpec = specPtr as SliceSpec;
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

  create(): ptr<ShapeChecker> {
    let p: usize = stdAlloc(sizeof(ShapeChecker));
    let c: ptr<ShapeChecker> = p as ptr<ShapeChecker>;
    c.errorCount = 0;
    return c;
  }

  checkEqual(a: ptr<Shape>, b: ptr<Shape>): ShapeCompat {
    let res: ShapeCompat = a.compatWith(b);
    if (res != ShapeCompat.Equal) this.errorCount += 1;
    return res;
  }

  checkMatMul(a: ptr<Shape>, b: ptr<Shape>): bool {
    if ((a as usize) == 0 || (b as usize) == 0 || a.ndims != 2 || b.ndims != 2 || a.d1 != b.d0) {
      this.errorCount += 1;
      return false;
    }
    return true;
  }

  checkSliceBounds(shape: ptr<Shape>, axis: i32, spec: ptr<SliceSpec>): bool {
    if ((shape as usize) == 0 || axis < 0 || axis >= shape.ndims) {
      this.errorCount += 1;
      return false;
    }
    if ((spec as usize) == 0 || spec.isAll != 0) return true;
    let dim: i32 = shape.getDim(axis);
    if (spec.isScalar != 0) {
      let ok: bool = spec.start >= 1 && spec.start <= dim;
      if (!ok) this.errorCount += 1;
      return ok;
    }
    let ok: bool = spec.start >= 1 && spec.stop >= 1 && spec.start <= dim && spec.stop <= dim;
    if (!ok) this.errorCount += 1;
    return ok;
  }

  errors(): i32 {
    if ((this as usize) == 0) return 0;
    return this.errorCount;
  }
}
