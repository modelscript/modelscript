// SPDX-License-Identifier: AGPL-3.0-or-later
// 1D Linear, Natural Cubic Spline, and 2D Bilinear Interpolation (f64).
// Zero hidden allocations: caller provides spline coefficient & scratch buffers.
import { stdAlloc } from "../alloc/arena";

export enum InterpMethod {
  Linear1D = 0,
  CubicSpline1D = 1,
  Pchip1D = 2,
  Bilinear2D = 3
}

export enum InterpStatus {
  Ok = 0,
  InvalidDimensions = 1,
  FitFailed = 2
}

export struct Interpolator {
  method: InterpMethod;
  lastStatus: InterpStatus;
  nx: i32;
  ny: i32;
  xs: ptr<f64>;
  ys: ptr<f64>;
  zs: ptr<f64>;
  b: ptr<f64>;
  c: ptr<f64>;
  d: ptr<f64>;
  work: ptr<f64>;

  fn create1D(method: InterpMethod, xs: ptr<f64>, ys: ptr<f64>, n: i32): ptr<Interpolator> {
    let dim: i32 = n > 0 ? n : 1;
    let it: ptr<Interpolator> = stdAlloc(sizeof(Interpolator) as i32) as ptr<Interpolator>;
    it.method = method;
    it.lastStatus = InterpStatus.Ok;
    it.nx = n;
    it.ny = 1;
    it.xs = xs;
    it.ys = ys;
    it.zs = 0 as ptr<f64>;
    it.b = stdAlloc(dim * 8) as ptr<f64>;
    it.c = stdAlloc(dim * 8) as ptr<f64>;
    it.d = stdAlloc(dim * 8) as ptr<f64>;
    it.work = stdAlloc(3 * dim * 8) as ptr<f64>;
    if (n <= 0) {
      it.lastStatus = InterpStatus.InvalidDimensions;
    } else {
      it.fit();
    }
    return it;
  }

  fn create2D(xs: ptr<f64>, ys: ptr<f64>, zs: ptr<f64>, nx: i32, ny: i32): ptr<Interpolator> {
    let it: ptr<Interpolator> = stdAlloc(sizeof(Interpolator) as i32) as ptr<Interpolator>;
    it.method = InterpMethod.Bilinear2D;
    it.lastStatus = (nx > 0 && ny > 0) ? InterpStatus.Ok : InterpStatus.InvalidDimensions;
    it.nx = nx;
    it.ny = ny;
    it.xs = xs;
    it.ys = ys;
    it.zs = zs;
    it.b = 0 as ptr<f64>;
    it.c = 0 as ptr<f64>;
    it.d = 0 as ptr<f64>;
    it.work = 0 as ptr<f64>;
    return it;
  }

  fn fit(self: ptr<Interpolator>): InterpStatus {
    if (self.nx <= 0) {
      self.lastStatus = InterpStatus.InvalidDimensions;
      return self.lastStatus;
    }
    let ok: bool = true;
    match (self.method) {
      CubicSpline1D => {
        ok = cubicSplineFitF64(self.xs, self.ys, self.nx, self.b, self.c, self.d, self.work);
      },
      Pchip1D => {
        ok = pchipFitF64(self.xs, self.ys, self.nx, self.d);
      },
      _ => { ok = true; }
    }
    self.lastStatus = ok ? InterpStatus.Ok : InterpStatus.FitFailed;
    return self.lastStatus;
  }

  fn eval(self: ptr<Interpolator>, x: f64): f64 {
    let out: f64 = 0.0;
    match (self.method) {
      Linear1D => { out = interp1LinearF64(self.xs, self.ys, self.nx, x); },
      CubicSpline1D => { out = cubicSplineEvalF64(self.xs, self.ys, self.b, self.c, self.d, self.nx, x); },
      Pchip1D => { out = pchipEvalF64(self.xs, self.ys, self.d, self.nx, x); },
      Bilinear2D => { out = interp2BilinearF64(self.xs, self.ys, self.zs, self.nx, self.ny, x, self.ny > 0 ? self.ys[0] : 0.0); }
    }
    return out;
  }

  fn eval2D(self: ptr<Interpolator>, x: f64, y: f64): f64 {
    return interp2BilinearF64(self.xs, self.ys, self.zs, self.nx, self.ny, x, y);
  }

  fn status(self: ptr<Interpolator>): InterpStatus {
    return self.lastStatus;
  }
}

@no_gc
function findInterval(xs: ptr<f64>, n: i32, x: f64): i32 {
  if (x <= xs[0]) return 0;
  if (x >= xs[n - 1]) return n - 2;
  let lo: i32 = 0;
  let hi: i32 = n - 1;
  while (lo + 1 < hi) {
    let mid: i32 = (lo + hi) >> 1;
    if (xs[mid] <= x) lo = mid;
    else hi = mid;
  }
  return lo;
}

@no_gc
export fn interp1LinearF64(xs: ptr<f64>, ys: ptr<f64>, n: i32, x: f64): f64 {
  if (n <= 0) return 0.0;
  if (n == 1) return ys[0];
  if (x <= xs[0]) return ys[0];
  if (x >= xs[n - 1]) return ys[n - 1];
  let i: i32 = findInterval(xs, n, x);
  let dx: f64 = xs[i + 1] - xs[i];
  if (dx == 0.0) return ys[i];
  let t: f64 = (x - xs[i]) / dx;
  return ys[i] + t * (ys[i + 1] - ys[i]);
}

// Fit natural cubic spline y_i + b_i*(x-x_i) + c_i*(x-x_i)^2 + d_i*(x-x_i)^3.
// `b`, `c`, `d` each have length >= n; `work` has length >= 3*n.
@no_gc
export fn cubicSplineFitF64(
  xs: ptr<f64>,
  ys: ptr<f64>,
  n: i32,
  b: ptr<f64>,
  c: ptr<f64>,
  d: ptr<f64>,
  work: ptr<f64>
): bool {
  if (n < 2) return false;
  let alpha: ptr<f64> = work;
  let l: ptr<f64> = ((work as usize) + ((n * 8) as usize)) as ptr<f64>;
  let z: ptr<f64> = ((work as usize) + ((2 * n * 8) as usize)) as ptr<f64>;

  for (let i: i32 = 1; i < n - 1; i += 1) {
    let h0: f64 = xs[i] - xs[i - 1];
    let h1: f64 = xs[i + 1] - xs[i];
    alpha[i] = (3.0 / h1) * (ys[i + 1] - ys[i]) - (3.0 / h0) * (ys[i] - ys[i - 1]);
  }

  l[0] = 1.0;
  d[0] = 0.0;
  z[0] = 0.0;
  for (let i: i32 = 1; i < n - 1; i += 1) {
    let h0: f64 = xs[i] - xs[i - 1];
    let h1: f64 = xs[i + 1] - xs[i];
    let li: f64 = 2.0 * (xs[i + 1] - xs[i - 1]) - h0 * d[i - 1];
    l[i] = li;
    d[i] = h1 / li;
    z[i] = (alpha[i] - h0 * z[i - 1]) / li;
  }

  l[n - 1] = 1.0;
  z[n - 1] = 0.0;
  c[n - 1] = 0.0;

  let j: i32 = n - 2;
  while (j >= 0) {
    let h: f64 = xs[j + 1] - xs[j];
    c[j] = z[j] - d[j] * c[j + 1];
    b[j] = (ys[j + 1] - ys[j]) / h - h * (c[j + 1] + 2.0 * c[j]) / 3.0;
    d[j] = (c[j + 1] - c[j]) / (3.0 * h);
    j -= 1;
  }
  return true;
}

@no_gc
export fn cubicSplineEvalF64(
  xs: ptr<f64>,
  ys: ptr<f64>,
  b: ptr<f64>,
  c: ptr<f64>,
  d: ptr<f64>,
  n: i32,
  x: f64
): f64 {
  if (n <= 0) return 0.0;
  if (n == 1) return ys[0];
  let i: i32 = findInterval(xs, n, x);
  let dx: f64 = x - xs[i];
  return ys[i] + dx * (b[i] + dx * (c[i] + dx * d[i]));
}

// 2D Bilinear interpolation on uniform/rectilinear grid `z[ny * nx]`.
@no_gc
export fn interp2BilinearF64(
  xs: ptr<f64>,
  ys: ptr<f64>,
  zs: ptr<f64>,
  nx: i32,
  ny: i32,
  x: f64,
  y: f64
): f64 {
  if (nx <= 0 || ny <= 0) return 0.0;
  let ix: i32 = findInterval(xs, nx, x);
  let iy: i32 = findInterval(ys, ny, y);
  let dx: f64 = xs[ix + 1] - xs[ix];
  let dy: f64 = ys[iy + 1] - ys[iy];
  let tx: f64 = dx != 0.0 ? (x - xs[ix]) / dx : 0.0;
  let ty: f64 = dy != 0.0 ? (y - ys[iy]) / dy : 0.0;

  let z00: f64 = zs[iy * nx + ix];
  let z10: f64 = zs[iy * nx + ix + 1];
  let z01: f64 = zs[(iy + 1) * nx + ix];
  let z11: f64 = zs[(iy + 1) * nx + ix + 1];
  let a: f64 = z00 + tx * (z10 - z00);
  let b: f64 = z01 + tx * (z11 - z01);
  return a + ty * (b - a);
}

// Monotone Piecewise Cubic Hermite Interpolating Polynomial (PCHIP) slopes `d[0..n-1]`.
// `d` must have length >= n.
@no_gc
export fn pchipFitF64(xs: ptr<f64>, ys: ptr<f64>, n: i32, d: ptr<f64>): bool {
  if (n < 2) return false;
  if (n == 2) {
    let slope: f64 = (ys[1] - ys[0]) / (xs[1] - xs[0]);
    d[0] = slope;
    d[1] = slope;
    return true;
  }

  for (let i: i32 = 1; i < n - 1; i += 1) {
    let h0: f64 = xs[i] - xs[i - 1];
    let h1: f64 = xs[i + 1] - xs[i];
    let s0: f64 = (ys[i] - ys[i - 1]) / h0;
    let s1: f64 = (ys[i + 1] - ys[i]) / h1;
    if ((s0 > 0.0 && s1 > 0.0) || (s0 < 0.0 && s1 < 0.0)) {
      let w1: f64 = 2.0 * h1 + h0;
      let w2: f64 = h1 + 2.0 * h0;
      d[i] = (w1 + w2) / (w1 / s0 + w2 / s1);
    } else {
      d[i] = 0.0;
    }
  }
  d[0] = (ys[1] - ys[0]) / (xs[1] - xs[0]);
  d[n - 1] = (ys[n - 1] - ys[n - 2]) / (xs[n - 1] - xs[n - 2]);
  return true;
}

@no_gc
export fn pchipEvalF64(xs: ptr<f64>, ys: ptr<f64>, d: ptr<f64>, n: i32, x: f64): f64 {
  if (n <= 0) return 0.0;
  if (n == 1) return ys[0];
  let i: i32 = findInterval(xs, n, x);
  let h: f64 = xs[i + 1] - xs[i];
  let t: f64 = (x - xs[i]) / h;
  let t2: f64 = t * t;
  let t3: f64 = t2 * t;
  let h00: f64 = 2.0 * t3 - 3.0 * t2 + 1.0;
  let h10: f64 = t3 - 2.0 * t2 + t;
  let h01: f64 = -2.0 * t3 + 3.0 * t2;
  let h11: f64 = t3 - t2;
  return h00 * ys[i] + h10 * h * d[i] + h01 * ys[i + 1] + h11 * h * d[i + 1];
}
