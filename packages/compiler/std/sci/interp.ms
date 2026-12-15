// SPDX-License-Identifier: AGPL-3.0-or-later
// 1D Linear, Natural Cubic Spline, and 2D Bilinear Interpolation (f64).
// Zero hidden allocations: caller provides spline coefficient & scratch buffers.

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
