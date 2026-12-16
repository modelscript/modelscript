// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica.Blocks.Tables CombiTable1D & CombiTable2D Interpolation Builtins.

import { stdAlloc } from "../alloc/arena";
import { interp1LinearF64, interp2BilinearF64 } from "../sci/interp";

export enum TableExtrapolation {
  HoldLast = 0,
  Linear = 1,
  Periodic = 2,
}

export enum TableInterpMethod {
  Linear1D = 0,
  Bilinear2D = 1,
}

export newtype TableColIdx = i32;

export struct DaeTable1D {
  rows: i32;
  cols: i32;
  dataPtr: ptr<f64>;
  xBufPtr: ptr<f64>;
  yBufPtr: ptr<f64>;

  fn create(rows: i32, cols: i32, dataPtr: ptr<f64>): ptr<DaeTable1D> {
    return daeTable1DNew(rows, cols, dataPtr) as ptr<DaeTable1D>;
  }

  fn eval(self: ptr<DaeTable1D>, colIdx: TableColIdx, u: f64): f64 {
    return daeTable1DEval(self as usize, colIdx as i32, u);
  }

  fn rowCount(self: ptr<DaeTable1D>): i32 {
    if ((self as usize) == 0) return 0;
    return self.rows;
  }

  fn colCount(self: ptr<DaeTable1D>): i32 {
    if ((self as usize) == 0) return 0;
    return self.cols;
  }
}

export fn daeTable1DNew(rows: i32, cols: i32, dataPtr: ptr<f64>): usize {
  let tp: usize = stdAlloc(sizeof(DaeTable1D));
  let t: DaeTable1D = changetype<DaeTable1D>(tp);
  t.rows = rows;
  t.cols = cols;
  t.dataPtr = dataPtr;
  t.xBufPtr = stdAlloc((rows > 0 ? rows : 1) * 8) as ptr<f64>;
  t.yBufPtr = stdAlloc((rows > 0 ? rows : 1) * 8) as ptr<f64>;
  for (let r: i32 = 0; r < rows; r += 1) {
    t.xBufPtr[r] = dataPtr[r * cols];
  }
  return tp;
}

@no_gc
export fn daeTable1DEval(tp: usize, colIdx: i32, u: f64): f64 {
  if (tp == 0) return 0.0;
  let t: DaeTable1D = changetype<DaeTable1D>(tp);
  if (t.rows <= 0 || colIdx < 1 || colIdx >= t.cols) return 0.0;
  for (let r: i32 = 0; r < t.rows; r += 1) {
    t.yBufPtr[r] = t.dataPtr[r * t.cols + colIdx];
  }
  return interp1LinearF64(t.xBufPtr, t.yBufPtr, t.rows, u);
}

@no_gc
fn table1DEvalExtrapKernel(t: ptr<DaeTable1D>, colIdx: i32, u: f64, extrap: i32): f64 {
  if ((t as usize) == 0 || t.rows <= 0 || colIdx < 1 || colIdx >= t.cols) return 0.0;
  for (let r: i32 = 0; r < t.rows; r += 1) {
    t.yBufPtr[r] = t.dataPtr[r * t.cols + colIdx];
  }
  let n: i32 = t.rows;
  if (n == 1) return t.yBufPtr[0];
  let xMin: f64 = t.xBufPtr[0];
  let xMax: f64 = t.xBufPtr[n - 1];
  if (extrap == (TableExtrapolation.Linear as i32)) {
    if (u < xMin) {
      let dx: f64 = t.xBufPtr[1] - xMin;
      if (dx == 0.0) return t.yBufPtr[0];
      return t.yBufPtr[0] + ((u - xMin) / dx) * (t.yBufPtr[1] - t.yBufPtr[0]);
    }
    if (u > xMax) {
      let dx: f64 = xMax - t.xBufPtr[n - 2];
      if (dx == 0.0) return t.yBufPtr[n - 1];
      return t.yBufPtr[n - 1] + ((u - xMax) / dx) * (t.yBufPtr[n - 1] - t.yBufPtr[n - 2]);
    }
  } else if (extrap == (TableExtrapolation.Periodic as i32)) {
    let span: f64 = xMax - xMin;
    if (span > 0.0) {
      let uq: f64 = u;
      while (uq < xMin) uq += span;
      while (uq > xMax) uq -= span;
      return interp1LinearF64(t.xBufPtr, t.yBufPtr, n, uq);
    }
  }
  return interp1LinearF64(t.xBufPtr, t.yBufPtr, n, u);
}

export struct DaeTable2D {
  nx: i32;
  ny: i32;
  xPtr: ptr<f64>;
  yPtr: ptr<f64>;
  zPtr: ptr<f64>;

  fn create(nx: i32, ny: i32, xPtr: ptr<f64>, yPtr: ptr<f64>, zPtr: ptr<f64>): ptr<DaeTable2D> {
    return daeTable2DNew(nx, ny, xPtr, yPtr, zPtr) as ptr<DaeTable2D>;
  }

  fn eval(self: ptr<DaeTable2D>, u1: f64, u2: f64): f64 {
    return daeTable2DEval(self as usize, u1, u2);
  }
}

export fn daeTable2DNew(nx: i32, ny: i32, xPtr: ptr<f64>, yPtr: ptr<f64>, zPtr: ptr<f64>): usize {
  let tp: usize = stdAlloc(sizeof(DaeTable2D));
  let t: DaeTable2D = changetype<DaeTable2D>(tp);
  t.nx = nx;
  t.ny = ny;
  t.xPtr = xPtr;
  t.yPtr = yPtr;
  t.zPtr = zPtr;
  return tp;
}

@no_gc
export fn daeTable2DEval(tp: usize, u1: f64, u2: f64): f64 {
  if (tp == 0) return 0.0;
  let t: DaeTable2D = changetype<DaeTable2D>(tp);
  if (t.nx <= 0 || t.ny <= 0) return 0.0;
  return interp2BilinearF64(t.xPtr, t.yPtr, t.zPtr, t.nx, t.ny, u1, u2);
}

export struct Table1D {
  raw: ptr<DaeTable1D>;
  extrap: i32;

  fn create(rows: i32, cols: i32, dataPtr: ptr<f64>): ptr<Table1D> {
    let p: usize = stdAlloc(sizeof(Table1D));
    let t: ptr<Table1D> = p as ptr<Table1D>;
    t.raw = DaeTable1D.create(rows, cols, dataPtr);
    t.extrap = TableExtrapolation.HoldLast as i32;
    return t;
  }

  fn fromRaw(raw: ptr<DaeTable1D>): ptr<Table1D> {
    let p: usize = stdAlloc(sizeof(Table1D));
    let t: ptr<Table1D> = p as ptr<Table1D>;
    t.raw = raw;
    t.extrap = TableExtrapolation.HoldLast as i32;
    return t;
  }

  fn setExtrapolation(self: ptr<Table1D>, extrap: TableExtrapolation): void {
    if ((self as usize) == 0) return;
    self.extrap = extrap as i32;
  }

  fn eval(self: ptr<Table1D>, colIdx: TableColIdx, u: f64): f64 {
    if ((self as usize) == 0) return 0.0;
    return table1DEvalExtrapKernel(self.raw, colIdx as i32, u, self.extrap);
  }

  fn rows(self: ptr<Table1D>): i32 {
    if ((self as usize) == 0 || (self.raw as usize) == 0) return 0;
    return self.raw.rows;
  }

  fn cols(self: ptr<Table1D>): i32 {
    if ((self as usize) == 0 || (self.raw as usize) == 0) return 0;
    return self.raw.cols;
  }
}

export struct Table2D {
  raw: ptr<DaeTable2D>;
  extrap: i32;

  fn create(nx: i32, ny: i32, xPtr: ptr<f64>, yPtr: ptr<f64>, zPtr: ptr<f64>): ptr<Table2D> {
    let p: usize = stdAlloc(sizeof(Table2D));
    let t: ptr<Table2D> = p as ptr<Table2D>;
    t.raw = DaeTable2D.create(nx, ny, xPtr, yPtr, zPtr);
    t.extrap = TableExtrapolation.HoldLast as i32;
    return t;
  }

  fn fromRaw(raw: ptr<DaeTable2D>): ptr<Table2D> {
    let p: usize = stdAlloc(sizeof(Table2D));
    let t: ptr<Table2D> = p as ptr<Table2D>;
    t.raw = raw;
    t.extrap = TableExtrapolation.HoldLast as i32;
    return t;
  }

  fn setExtrapolation(self: ptr<Table2D>, extrap: TableExtrapolation): void {
    if ((self as usize) == 0) return;
    self.extrap = extrap as i32;
  }

  fn eval(self: ptr<Table2D>, u1: f64, u2: f64): f64 {
    if ((self as usize) == 0) return 0.0;
    return daeTable2DEval(self.raw as usize, u1, u2);
  }

  fn sizeX(self: ptr<Table2D>): i32 {
    if ((self as usize) == 0 || (self.raw as usize) == 0) return 0;
    return self.raw.nx;
  }

  fn sizeY(self: ptr<Table2D>): i32 {
    if ((self as usize) == 0 || (self.raw as usize) == 0) return 0;
    return self.raw.ny;
  }
}
