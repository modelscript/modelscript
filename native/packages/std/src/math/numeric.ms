// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation numerical methods: root finding, quadrature, interpolation, and dense LU solve.
// All functions are `@effects(no_alloc)` and bare-metal safe.
import { abs, isNaN, max } from "@modelscript/std/core/math";

const F64_EPS: f64 = 2.220446049250313e-16;

// 5-point Gauss-Legendre nodes and weights on [-1, 1].
const GL5_X1: f64 = 0.53846931010568309103631442070021;
const GL5_X2: f64 = 0.90617984593866399279762687829939;
const GL5_W0: f64 = 128.0 / 225.0;
const GL5_W1: f64 = 0.47862867049936646804129151483564;
const GL5_W2: f64 = 0.23692688505618908751426404071992;

export struct RootResult {
  root: f64;
  fVal: f64;
  iters: i32;
  converged: bool;
}

// Bisection root finder on bracket [a, b] where f(a) and f(b) have opposite signs.
export function bisect(f: (f64) => f64, a: f64, b: f64, tol: f64, maxIters: i32): RootResult {
  let lo = a;
  let hi = b;
  let flo = f(lo);
  let fhi = f(hi);
  if (isNaN(flo) || isNaN(fhi)) {
    return RootResult { root: lo, fVal: flo, iters: 0, converged: false };
  }
  if (flo == 0.0) {
    return RootResult { root: lo, fVal: flo, iters: 0, converged: true };
  }
  if (fhi == 0.0) {
    return RootResult { root: hi, fVal: fhi, iters: 0, converged: true };
  }
  if ((flo > 0.0 && fhi > 0.0) || (flo < 0.0 && fhi < 0.0) || maxIters <= 0) {
    return RootResult { root: lo, fVal: flo, iters: 0, converged: false };
  }

  let t = max(tol, 0.0);
  let mid = lo;
  let fmid = flo;
  for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
    mid = lo + 0.5 * (hi - lo);
    fmid = f(mid);
    if (isNaN(fmid)) {
      return RootResult { root: mid, fVal: fmid, iters: iter, converged: false };
    }
    if (fmid == 0.0 || 0.5 * abs(hi - lo) <= t || mid == lo || mid == hi) {
      return RootResult { root: mid, fVal: fmid, iters: iter, converged: true };
    }
    if ((flo > 0.0 && fmid < 0.0) || (flo < 0.0 && fmid > 0.0)) {
      hi = mid;
      fhi = fmid;
    } else {
      lo = mid;
      flo = fmid;
    }
  }
  return RootResult { root: mid, fVal: fmid, iters: maxIters, converged: false };
}

// Brent-Dekker root finder combining bisection, secant, and inverse quadratic interpolation.
export function brent(f: (f64) => f64, a: f64, b: f64, tol: f64, maxIters: i32): RootResult {
  let xa = a;
  let xb = b;
  let fa = f(xa);
  let fb = f(xb);
  if (isNaN(fa) || isNaN(fb)) {
    return RootResult { root: xa, fVal: fa, iters: 0, converged: false };
  }
  if (fa == 0.0) {
    return RootResult { root: xa, fVal: fa, iters: 0, converged: true };
  }
  if (fb == 0.0) {
    return RootResult { root: xb, fVal: fb, iters: 0, converged: true };
  }
  if ((fa > 0.0 && fb > 0.0) || (fa < 0.0 && fb < 0.0) || maxIters <= 0) {
    return RootResult { root: xb, fVal: fb, iters: 0, converged: false };
  }

  let xc = xa;
  let fc = fa;
  let d = xb - xa;
  let e = d;
  let t = max(tol, 0.0);

  for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
    if ((fb > 0.0 && fc > 0.0) || (fb < 0.0 && fc < 0.0)) {
      xc = xa;
      fc = fa;
      d = xb - xa;
      e = d;
    }
    if (abs(fc) < abs(fb)) {
      xa = xb;
      xb = xc;
      xc = xa;
      fa = fb;
      fb = fc;
      fc = fa;
    }

    let tol1 = 2.0 * F64_EPS * abs(xb) + 0.5 * t;
    let xm = 0.5 * (xc - xb);
    if (abs(xm) <= tol1 || fb == 0.0) {
      return RootResult { root: xb, fVal: fb, iters: iter, converged: true };
    }

    if (abs(e) >= tol1 && abs(fa) > abs(fb)) {
      let s = fb / fa;
      let p = 0.0;
      let q = 0.0;
      if (xa == xc) {
        // Secant interpolation step.
        p = 2.0 * xm * s;
        q = 1.0 - s;
      } else {
        // Inverse quadratic interpolation step.
        q = fa / fc;
        let r = fb / fc;
        p = s * (2.0 * xm * q * (q - r) - (xb - xa) * (r - 1.0));
        q = (q - 1.0) * (r - 1.0) * (s - 1.0);
      }
      if (p > 0.0) {
        q = -q;
      }
      p = abs(p);
      let min1 = 3.0 * xm * q - abs(tol1 * q);
      let min2 = abs(e * q);
      let bound = min1 if min1 < min2 else min2;
      if (2.0 * p < bound) {
        e = d;
        d = p / q;
      } else {
        d = xm;
        e = d;
      }
    } else {
      d = xm;
      e = d;
    }

    xa = xb;
    fa = fb;
    if (abs(d) > tol1) {
      xb += d;
    } else {
      xb += (tol1 if xm > 0.0 else -tol1);
    }
    fb = f(xb);
    if (isNaN(fb)) {
      return RootResult { root: xb, fVal: fb, iters: iter, converged: false };
    }
  }
  return RootResult { root: xb, fVal: fb, iters: maxIters, converged: false };
}

// 1D Newton-Raphson root finder using analytic derivative `df`.
export function newton1D(
  f: (f64) => f64,
  df: (f64) => f64,
  x0: f64,
  tol: f64,
  maxIters: i32
): RootResult {
  let x = x0;
  let fx = f(x);
  let t = max(tol, 0.0);
  if (isNaN(fx)) {
    return RootResult { root: x, fVal: fx, iters: 0, converged: false };
  }
  if (abs(fx) <= t) {
    return RootResult { root: x, fVal: fx, iters: 0, converged: true };
  }
  if (maxIters <= 0) {
    return RootResult { root: x, fVal: fx, iters: 0, converged: false };
  }

  for (let iter: i32 = 1; iter <= maxIters; iter += 1) {
    let dfx = df(x);
    if (isNaN(dfx) || dfx == 0.0) {
      return RootResult { root: x, fVal: fx, iters: iter, converged: false };
    }
    let step = fx / dfx;
    x -= step;
    fx = f(x);
    if (isNaN(fx)) {
      return RootResult { root: x, fVal: fx, iters: iter, converged: false };
    }
    if (fx == 0.0 || abs(step) <= t) {
      return RootResult { root: x, fVal: fx, iters: iter, converged: true };
    }
  }
  return RootResult { root: x, fVal: fx, iters: maxIters, converged: false };
}

// Composite Simpson's rule on [a, b]; automatically rounds `n` up to an even integer >= 2.
export function simpson(f: (f64) => f64, a: f64, b: f64, n: isize): f64 {
  if (a == b) return 0.0;
  let m: isize = 2 if n < 2 else n;
  if ((m & 1) != 0) m += 1;
  let h = (b - a) / (m as f64);
  let sum = f(a) + f(b);
  for (let i: isize = 1; i < m; i += 1) {
    let x = a + (i as f64) * h;
    let w: f64 = 4.0 if ((i & 1) != 0) else 2.0;
    sum += w * f(x);
  }
  return sum * (h / 3.0);
}

// Composite 5-point Gauss-Legendre quadrature on [a, b] (exact for polynomials up to degree 9).
export function gaussLegendre5(f: (f64) => f64, a: f64, b: f64, panels: isize): f64 {
  if (a == b) return 0.0;
  let np: isize = 1 if panels < 1 else panels;
  let panelW = (b - a) / (np as f64);
  let half = 0.5 * panelW;
  let total = 0.0;
  for (let p: isize = 0; p < np; p += 1) {
    let mid = a + ((p as f64) + 0.5) * panelW;
    let dx1 = half * GL5_X1;
    let dx2 = half * GL5_X2;
    let acc = GL5_W0 * f(mid) +
      GL5_W1 * (f(mid - dx1) + f(mid + dx1)) +
      GL5_W2 * (f(mid - dx2) + f(mid + dx2));
    total += half * acc;
  }
  return total;
}

// Linear interpolation between `a` and `b` at parameter `t`.
export function lerp(a: f64, b: f64, t: f64): f64 {
  return (1.0 - t) * a + t * b;
}

// 1D linear interpolation over sorted knots `xs[0..n]` / `ys[0..n]` with boundary clamping.
export function interp1DLinear(xs: f64*, ys: f64*, n: isize, x: f64): f64 {
  if (n <= 0) return 0.0;
  unsafe {
    if (n == 1) return ys[0];
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];

    let lo: isize = 0;
    let hi: isize = n - 1;
    while (hi - lo > 1) {
      let mid = lo + ((hi - lo) >> 1);
      if (xs[mid] <= x) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    let x0 = xs[lo];
    let x1 = xs[hi];
    let y0 = ys[lo];
    let y1 = ys[hi];
    let dx = x1 - x0;
    if (dx == 0.0) return y0;
    return lerp(y0, y1, (x - x0) / dx);
  }
}

// Zero-allocation Gaussian elimination with partial pivoting on row-major `n x n` matrix `a`
// and RHS `b`, writing solution into `x`. Mutates `a` and `b` in place.
// Returns `false` if `n <= 0` or the matrix is singular.
export function luSolveInPlace(a: f64*, b: f64*, x: f64*, n: isize): bool {
  if (n <= 0) return false;
  unsafe {
    // Compute matrix magnitude for scale-invariant singularity detection.
    let maxA = 0.0;
    let total = n * n;
    for (let idx: isize = 0; idx < total; idx += 1) {
      let v = abs(a[idx]);
      if (isNaN(v)) return false;
      if (v > maxA) maxA = v;
    }
    if (maxA == 0.0) return false;
    let singTol = 1e-15 * maxA;

    // Forward elimination with partial pivoting.
    for (let k: isize = 0; k < n; k += 1) {
      let piv = k;
      let pivAbs = abs(a[k * n + k]);
      for (let r: isize = k + 1; r < n; r += 1) {
        let cand = abs(a[r * n + k]);
        if (cand > pivAbs) {
          pivAbs = cand;
          piv = r;
        }
      }
      if (isNaN(pivAbs) || pivAbs <= singTol) return false;

      if (piv != k) {
        let rowK = k * n;
        let rowP = piv * n;
        for (let c: isize = k; c < n; c += 1) {
          let tmp = a[rowK + c];
          a[rowK + c] = a[rowP + c];
          a[rowP + c] = tmp;
        }
        let bt = b[k];
        b[k] = b[piv];
        b[piv] = bt;
      }

      let rowK = k * n;
      let diag = a[rowK + k];
      for (let r: isize = k + 1; r < n; r += 1) {
        let rowR = r * n;
        let factor = a[rowR + k] / diag;
        a[rowR + k] = 0.0;
        for (let c: isize = k + 1; c < n; c += 1) {
          a[rowR + c] = a[rowR + c] - factor * a[rowK + c];
        }
        b[r] = b[r] - factor * b[k];
      }
    }

    // Back substitution.
    let i = n;
    while (i > 0) {
      i -= 1;
      let rowI = i * n;
      let sum = b[i];
      for (let c: isize = i + 1; c < n; c += 1) {
        sum -= a[rowI + c] * x[c];
      }
      x[i] = sum / a[rowI + i];
    }
  }
  return true;
}

function isFiniteF64(x: f64): bool {
  let inf = 1.0 / 0.0;
  return !isNaN(x) && abs(x) < inf;
}

// Non-mutating Thomas algorithm for tridiagonal systems A * x = rhs.
// `sub[i]` is A[i, i-1] (`sub[0]` unused), `diag[i]` is A[i, i], `sup[i]` is A[i, i+1] (`sup[n-1]` unused).
// Does not modify `sub`, `diag`, `sup`, or `rhs`.
// `scratch` must have length >= 2 * n (`cPrime`, `dPrime`).
// Returns `false` if `n <= 0` or a zero/non-finite pivot or result is encountered.
export function tridiagSolve(
  sub: f64*,
  diag: f64*,
  sup: f64*,
  rhs: f64*,
  xOut: f64*,
  scratch: f64*,
  n: isize
): bool {
  if (n <= 0) return false;
  unsafe {
    if (n == 1) {
      let d0 = diag[0];
      let r0 = rhs[0];
      if (!isFiniteF64(d0) || d0 == 0.0 || !isFiniteF64(r0)) return false;
      let x0 = r0 / d0;
      if (!isFiniteF64(x0)) return false;
      xOut[0] = x0;
      return true;
    }

    let cPrime = &scratch[0];
    let dPrime = &scratch[n];

    let piv0 = diag[0];
    if (!isFiniteF64(piv0) || piv0 == 0.0) return false;
    let cp0 = sup[0] / piv0;
    let dp0 = rhs[0] / piv0;
    if (!isFiniteF64(cp0) || !isFiniteF64(dp0)) return false;
    cPrime[0] = cp0;
    dPrime[0] = dp0;

    let last = n - 1;
    for (let i: isize = 1; i < n; i += 1) {
      let denom = diag[i] - sub[i] * cPrime[i - 1];
      if (!isFiniteF64(denom) || denom == 0.0) return false;
      if (i < last) {
        let cpi = sup[i] / denom;
        if (!isFiniteF64(cpi)) return false;
        cPrime[i] = cpi;
      }
      let dpi = (rhs[i] - sub[i] * dPrime[i - 1]) / denom;
      if (!isFiniteF64(dpi)) return false;
      dPrime[i] = dpi;
    }

    let xLast = dPrime[last];
    if (!isFiniteF64(xLast)) return false;
    xOut[last] = xLast;

    let i = last;
    while (i > 0) {
      i -= 1;
      let xi = dPrime[i] - cPrime[i] * xOut[i + 1];
      if (!isFiniteF64(xi)) return false;
      xOut[i] = xi;
    }
  }
  return true;
}

// Shared C^2 cubic spline builder storing [a_i, b_i, c_i, d_i] per interval in `coeffsOut`
// (length >= 4 * (n - 1)) such that S_i(x) = a_i + b_i*dx + c_i*dx^2 + d_i*dx^3 with dx = x - xs[i].
// `scratch` must have length >= 7 * n (`sub, diag, sup, rhs, c, thomasScratch[2*n]`).
function buildCubicSpline(
  xs: f64*,
  ys: f64*,
  dy0: f64,
  dyN: f64,
  clamped: bool,
  coeffsOut: f64*,
  scratch: f64*,
  n: isize
): bool {
  if (n < 2) return false;
  if (clamped && (!isFiniteF64(dy0) || !isFiniteF64(dyN))) return false;
  unsafe {
    for (let i: isize = 0; i < n; i += 1) {
      if (!isFiniteF64(xs[i]) || !isFiniteF64(ys[i])) return false;
      if (i > 0 && !(xs[i] > xs[i - 1])) return false;
    }

    let sub = &scratch[0];
    let diag = &scratch[n];
    let sup = &scratch[2 * n];
    let rhs = &scratch[3 * n];
    let c = &scratch[4 * n];
    let thomasScratch = &scratch[5 * n];

    let last = n - 1;
    if (clamped) {
      let h0 = xs[1] - xs[0];
      let slope0 = (ys[1] - ys[0]) / h0;
      sub[0] = 0.0;
      diag[0] = 2.0 * h0;
      sup[0] = h0;
      rhs[0] = 3.0 * (slope0 - dy0);

      let hLast = xs[last] - xs[last - 1];
      let slopeLast = (ys[last] - ys[last - 1]) / hLast;
      sub[last] = hLast;
      diag[last] = 2.0 * hLast;
      sup[last] = 0.0;
      rhs[last] = 3.0 * (dyN - slopeLast);
    } else {
      sub[0] = 0.0;
      diag[0] = 1.0;
      sup[0] = 0.0;
      rhs[0] = 0.0;

      sub[last] = 0.0;
      diag[last] = 1.0;
      sup[last] = 0.0;
      rhs[last] = 0.0;
    }

    for (let i: isize = 1; i < last; i += 1) {
      let hPrev = xs[i] - xs[i - 1];
      let hNext = xs[i + 1] - xs[i];
      let slopePrev = (ys[i] - ys[i - 1]) / hPrev;
      let slopeNext = (ys[i + 1] - ys[i]) / hNext;
      sub[i] = hPrev;
      diag[i] = 2.0 * (hPrev + hNext);
      sup[i] = hNext;
      rhs[i] = 3.0 * (slopeNext - slopePrev);
    }

    if (!tridiagSolve(sub, diag, sup, rhs, c, thomasScratch, n)) {
      return false;
    }

    for (let i: isize = 0; i < last; i += 1) {
      let h = xs[i + 1] - xs[i];
      let slope = (ys[i + 1] - ys[i]) / h;
      let ci = c[i];
      let cNext = c[i + 1];
      let bi = slope - (h / 3.0) * (2.0 * ci + cNext);
      let di = (cNext - ci) / (3.0 * h);
      let base = i * 4;
      coeffsOut[base] = ys[i];
      coeffsOut[base + 1] = bi;
      coeffsOut[base + 2] = ci;
      coeffsOut[base + 3] = di;
    }
  }
  return true;
}

// Fits a C^2 natural cubic spline (S''(xs[0]) = S''(xs[n-1]) = 0) over strictly increasing knots.
// Writes 4 coefficients [a_i, b_i, c_i, d_i] per interval into `coeffsOut` (length >= 4 * (n - 1)).
// `scratch` must have length >= 7 * n (`sub, diag, sup, rhs, c, thomasScratch[2*n]`).
export function cubicSplineNatural(
  xs: f64*,
  ys: f64*,
  coeffsOut: f64*,
  scratch: f64*,
  n: isize
): bool {
  return buildCubicSpline(xs, ys, 0.0, 0.0, false, coeffsOut, scratch, n);
}

// Fits a C^2 clamped cubic spline (S'(xs[0]) = dy0, S'(xs[n-1]) = dyN) over strictly increasing knots.
// Writes 4 coefficients [a_i, b_i, c_i, d_i] per interval into `coeffsOut` (length >= 4 * (n - 1)).
// `scratch` must have length >= 7 * n (`sub, diag, sup, rhs, c, thomasScratch[2*n]`).
export function cubicSplineClamped(
  xs: f64*,
  ys: f64*,
  dy0: f64,
  dyN: f64,
  coeffsOut: f64*,
  scratch: f64*,
  n: isize
): bool {
  return buildCubicSpline(xs, ys, dy0, dyN, true, coeffsOut, scratch, n);
}

function findSplineInterval(xs: f64*, n: isize, x: f64): isize {
  unsafe {
    if (x <= xs[0]) return 0;
    if (x >= xs[n - 1]) return n - 2;
    let lo: isize = 0;
    let hi: isize = n - 1;
    while (hi - lo > 1) {
      let mid = lo + ((hi - lo) >> 1);
      if (xs[mid] <= x) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return lo;
  }
}

// Evaluates a fitted cubic spline at `x` via O(log n) binary search and Horner's scheme.
// Outside [xs[0], xs[n-1]], clamps to the endpoint interval polynomial.
export function cubicSplineEval(xs: f64*, coeffs: f64*, n: isize, x: f64): f64 {
  if (n < 2) return 0.0;
  if (isNaN(x)) return x;
  let i = findSplineInterval(xs, n, x);
  unsafe {
    let dx = x - xs[i];
    let base = i * 4;
    let a = coeffs[base];
    let b = coeffs[base + 1];
    let c = coeffs[base + 2];
    let d = coeffs[base + 3];
    return a + dx * (b + dx * (c + dx * d));
  }
}

// Evaluates the exact first derivative S'(x) of a fitted cubic spline at `x`.
// Outside [xs[0], xs[n-1]], clamps to the endpoint interval polynomial derivative.
export function cubicSplineDeriv(xs: f64*, coeffs: f64*, n: isize, x: f64): f64 {
  if (n < 2) return 0.0;
  if (isNaN(x)) return x;
  let i = findSplineInterval(xs, n, x);
  unsafe {
    let dx = x - xs[i];
    let base = i * 4;
    let b = coeffs[base + 1];
    let c = coeffs[base + 2];
    let d = coeffs[base + 3];
    return b + dx * (2.0 * c + dx * (3.0 * d));
  }
}
