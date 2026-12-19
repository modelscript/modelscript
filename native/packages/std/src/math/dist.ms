// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation special functions, probability distributions, non-parametric
// quantiles, and hypothesis tests over contiguous `f64` buffers.
// All functions are `@no_alloc` and bare-metal safe (0 arena bytes).
import {
  LN2,
  PI,
  abs,
  copysign,
  exp,
  expm1,
  floor,
  isNaN,
  log,
  log1p,
  max,
  min,
  sin,
  sqrt,
  tan,
  trunc,
} from "@modelscript/std/core/math";

const INV_SQRT2: f64 = 0.7071067811865476;
const INV_SQRT_PI: f64 = 0.564189583547756286948;
const SQRT_2PI: f64 = 2.506628274631000241612;
const INV_SQRT_2PI: f64 = 0.39894228040143267794;
const HALF_LOG_2PI: f64 = 0.91893853320467274178;
const LOG_PI: f64 = 1.14472988584940017414;
const FPMIN: f64 = 1.0e-300;
const CF_EPS: f64 = 1.0e-15;
const MAX_CF_ITERS: i32 = 500;
const MAX_SERIES_ITERS: i32 = 500;

// ---------------------------------------------------------------------------
// Special Functions
// ---------------------------------------------------------------------------

// Cody (1969) rational Chebyshev core for `erf`/`erfc`.
// If `wantErfc` is false, returns `erf(x)`; otherwise returns `erfc(x)`.
@no_alloc
function calerf(x: f64, wantErfc: bool): f64 {
  if (isNaN(x)) return x;
  let inf = 1.0 / 0.0;
  let ax = abs(x);
  if (ax == inf) {
    if (wantErfc) return 2.0 if x < 0.0 else 0.0;
    return -1.0 if x < 0.0 else 1.0;
  }

  // Region 1: |x| <= 0.46875 (15/32)
  if (ax <= 0.46875) {
    let ysq = x * x;
    let xnum = 1.85777706184603153e-01 * ysq;
    let xden = ysq;
    xnum = (xnum + 3.16112374387056560e+00) * ysq;
    xden = (xden + 2.36012909523441209e+01) * ysq;
    xnum = (xnum + 1.13864154151050156e+02) * ysq;
    xden = (xden + 2.44024637934444173e+02) * ysq;
    xnum = (xnum + 3.77485237685302021e+02) * ysq;
    xden = (xden + 1.28261652607737228e+03) * ysq;
    let e = x * (xnum + 3.20937758913846947e+03) / (xden + 2.84423683343917062e+03);
    if (wantErfc) return 1.0 - e;
    return e;
  }

  // Region 2: 0.46875 < |x| <= 4.0
  if (ax <= 4.0) {
    let xnum = 2.15311535474403846e-08 * ax;
    let xden = ax;
    xnum = (xnum + 5.64188496988670089e-01) * ax;
    xden = (xden + 1.57449261107098347e+01) * ax;
    xnum = (xnum + 8.88314979438837594e+00) * ax;
    xden = (xden + 1.17693950891312499e+02) * ax;
    xnum = (xnum + 6.61191906371416295e+01) * ax;
    xden = (xden + 5.37181101862009858e+02) * ax;
    xnum = (xnum + 2.98635138197400131e+02) * ax;
    xden = (xden + 1.62138957456669019e+03) * ax;
    xnum = (xnum + 8.81952221241769090e+02) * ax;
    xden = (xden + 3.29079923573345963e+03) * ax;
    xnum = (xnum + 1.71204761263407058e+03) * ax;
    xden = (xden + 4.36261909014324716e+03) * ax;
    xnum = (xnum + 2.05107837782607147e+03) * ax;
    xden = (xden + 3.43936767414372164e+03) * ax;
    let res = (xnum + 1.23033935479799725e+03) / (xden + 1.23033935480374942e+03);
    let xsq = trunc(ax * 16.0) / 16.0;
    let dl = (ax - xsq) * (ax + xsq);
    let ec = exp(-xsq * xsq) * exp(-dl) * res;
    if (wantErfc) {
      return (2.0 - ec) if x < 0.0 else ec;
    }
    if (x < 0.0) return (ec - 0.5) - 0.5;
    return (0.5 - ec) + 0.5;
  }

  // Region 3: |x| > 4.0
  if (ax > 27.3) {
    if (wantErfc) return 2.0 if x < 0.0 else 0.0;
    return -1.0 if x < 0.0 else 1.0;
  }
  let ysq = 1.0 / (ax * ax);
  let xnum = 1.63153871373020978e-02 * ysq;
  let xden = ysq;
  xnum = (xnum + 3.05326634961232344e-01) * ysq;
  xden = (xden + 2.56852019228982242e+00) * ysq;
  xnum = (xnum + 3.60344899949804439e-01) * ysq;
  xden = (xden + 1.87295284992346047e+00) * ysq;
  xnum = (xnum + 1.25781726111229246e-01) * ysq;
  xden = (xden + 5.27905102951428412e-01) * ysq;
  xnum = (xnum + 1.60837851487422766e-02) * ysq;
  xden = (xden + 6.05183413124413191e-02) * ysq;
  let res = ysq * (xnum + 6.58749161529837803e-04) / (xden + 2.33520497626869185e-03);
  res = (INV_SQRT_PI - res) / ax;
  let xsq = trunc(ax * 16.0) / 16.0;
  let dl = (ax - xsq) * (ax + xsq);
  let ec = exp(-xsq * xsq) * exp(-dl) * res;
  if (wantErfc) {
    return (2.0 - ec) if x < 0.0 else ec;
  }
  if (x < 0.0) return ec - 1.0;
  return 1.0 - ec;
}

// Gauss error function `erf(x) = (2/sqrt(pi)) * int_0^x exp(-t^2) dt`.
@no_alloc
export function erf(x: f64): f64 {
  return calerf(x, false);
}

// Complementary error function `erfc(x) = 1 - erf(x)`.
@no_alloc
export function erfc(x: f64): f64 {
  return calerf(x, true);
}

// Lanczos g=7, n=9 approximation for `ln(Gamma(x))` on `x >= 0.5`.
@no_alloc
function lgammaPos(x: f64): f64 {
  let z = x - 1.0;
  let a = 0.99999999999980993;
  a += 676.5203681218851 / (z + 1.0);
  a += -1259.1392167224028 / (z + 2.0);
  a += 771.32342877765313 / (z + 3.0);
  a += -176.61502916214059 / (z + 4.0);
  a += 12.507343278686905 / (z + 5.0);
  a += -0.13857109526572012 / (z + 6.0);
  a += 9.9843695780195716e-6 / (z + 7.0);
  a += 1.5056327351493116e-7 / (z + 8.0);
  let t = z + 7.5;
  return HALF_LOG_2PI + (z + 0.5) * log(t) - t + log(a);
}

// Natural logarithm of `|Gamma(x)|` via Lanczos (g=7, n=9) and Euler reflection.
@no_alloc
export function lgamma(x: f64): f64 {
  if (isNaN(x)) return x;
  let inf = 1.0 / 0.0;
  if (x == inf || x == -inf) return inf;
  if (x == 1.0 || x == 2.0) return 0.0;
  if (x <= 0.0 && floor(x) == x) return inf;
  if (x >= 0.5) return lgammaPos(x);
  let s = abs(sin(PI * x));
  if (s == 0.0) return inf;
  return LOG_PI - log(s) - lgammaPos(1.0 - x);
}

// Gamma function `Gamma(x)`.
@no_alloc
export function tgamma(x: f64): f64 {
  if (isNaN(x)) return x;
  let inf = 1.0 / 0.0;
  if (x == inf) return inf;
  if (x == -inf) return 0.0 / 0.0;
  if (x == 0.0) return copysign(inf, x);
  if (x < 0.0 && floor(x) == x) return 0.0 / 0.0;
  if (x == 1.0 || x == 2.0) return 1.0;
  if (x >= 0.5) {
    if (x > 171.6243769563027) return inf;
    return exp(lgammaPos(x));
  }
  let s = sin(PI * x);
  if (s == 0.0) return 0.0 / 0.0;
  let lg = lgammaPos(1.0 - x);
  if (lg > 709.0) {
    return copysign(exp(LOG_PI - lg - log(abs(s))), s);
  }
  return PI / (s * exp(lg));
}

// Log-beta function `ln(B(a, b)) = ln(Gamma(a)) + ln(Gamma(b)) - ln(Gamma(a + b))`.
@no_alloc
export function lbeta(a: f64, b: f64): f64 {
  if (isNaN(a) || isNaN(b) || a <= 0.0 || b <= 0.0) return 0.0 / 0.0;
  return lgamma(a) + lgamma(b) - lgamma(a + b);
}

// Euler beta function `B(a, b) = Gamma(a) * Gamma(b) / Gamma(a + b)`.
@no_alloc
export function betaFn(a: f64, b: f64): f64 {
  let lb = lbeta(a, b);
  if (isNaN(lb)) return lb;
  return exp(lb);
}

// Power series for regularized lower incomplete gamma `P(a, x)` (best for `x < a + 1`).
@no_alloc
function gammaIncSeries(a: f64, x: f64): f64 {
  let logPrefix = a * log(x) - x - lgammaPosOrReflect(a);
  let ap = a;
  let term = 1.0 / a;
  let sum = term;
  let i = 0;
  while (i < MAX_SERIES_ITERS) {
    ap += 1.0;
    term *= x / ap;
    sum += term;
    if (abs(term) <= abs(sum) * 1.0e-16) break;
    i += 1;
  }
  let p = exp(logPrefix + log(sum)) if logPrefix < -700.0 else (sum * exp(logPrefix));
  if (p < 0.0) return 0.0;
  if (p > 1.0) return 1.0;
  return p;
}

@no_alloc
function lgammaPosOrReflect(a: f64): f64 {
  if (a >= 0.5) return lgammaPos(a);
  return LOG_PI - log(abs(sin(PI * a))) - lgammaPos(1.0 - a);
}

// Modified Lentz continued fraction for regularized upper incomplete gamma `Q(a, x)` (best for `x >= a + 1`).
@no_alloc
function gammaIncCf(a: f64, x: f64): f64 {
  let logPrefix = a * log(x) - x - lgammaPosOrReflect(a);
  let b = x + 1.0 - a;
  let c = 1.0 / FPMIN;
  let d = 1.0 / (FPMIN if abs(b) < FPMIN else b);
  let h = d;
  let i = 1;
  while (i <= MAX_CF_ITERS) {
    let fi = i as f64;
    let an = -fi * (fi - a);
    b += 2.0;
    d = an * d + b;
    if (abs(d) < FPMIN) d = FPMIN;
    c = b + an / c;
    if (abs(c) < FPMIN) c = FPMIN;
    d = 1.0 / d;
    let del = d * c;
    h *= del;
    if (abs(del - 1.0) <= CF_EPS) break;
    i += 1;
  }
  let q = exp(logPrefix + log(h)) if logPrefix < -700.0 else (exp(logPrefix) * h);
  if (q < 0.0) return 0.0;
  if (q > 1.0) return 1.0;
  return q;
}

// Regularized lower incomplete gamma function `P(a, x) = gamma(a, x) / Gamma(a)`.
@no_alloc
export function gammaIncLowerP(a: f64, x: f64): f64 {
  if (isNaN(a) || isNaN(x) || a <= 0.0 || x < 0.0) return 0.0 / 0.0;
  if (x == 0.0) return 0.0;
  if (x == 1.0 / 0.0) return 1.0;
  if (x < a + 1.0) return gammaIncSeries(a, x);
  return 1.0 - gammaIncCf(a, x);
}

// Regularized upper incomplete gamma function `Q(a, x) = Gamma(a, x) / Gamma(a)`.
@no_alloc
export function gammaIncUpperQ(a: f64, x: f64): f64 {
  if (isNaN(a) || isNaN(x) || a <= 0.0 || x < 0.0) return 0.0 / 0.0;
  if (x == 0.0) return 1.0;
  if (x == 1.0 / 0.0) return 0.0;
  if (x < a + 1.0) return 1.0 - gammaIncSeries(a, x);
  return gammaIncCf(a, x);
}

// Regularized incomplete beta function `I_x(a, b)` via symmetry + modified Lentz CF.
@no_alloc
export function betaIncI(x: f64, a: f64, b: f64): f64 {
  if (isNaN(x) || isNaN(a) || isNaN(b) || a <= 0.0 || b <= 0.0 || x < 0.0 || x > 1.0) {
    return 0.0 / 0.0;
  }
  if (x == 0.0) return 0.0;
  if (x == 1.0) return 1.0;

  let flip = false;
  let xx = x;
  let aa = a;
  let bb = b;
  if (xx > (aa + 1.0) / (aa + bb + 2.0)) {
    flip = true;
    xx = 1.0 - xx;
    aa = b;
    bb = a;
  }

  let logBt = lgammaPosOrReflect(aa + bb) - lgammaPosOrReflect(aa) - lgammaPosOrReflect(bb)
    + aa * log(xx) + bb * log1p(-xx);

  let qab = aa + bb;
  let qap = aa + 1.0;
  let qam = aa - 1.0;
  let c = 1.0;
  let d = 1.0 - qab * xx / qap;
  if (abs(d) < FPMIN) d = FPMIN;
  d = 1.0 / d;
  let h = d;

  let m = 1;
  while (m <= MAX_CF_ITERS) {
    let mf = m as f64;
    let m2 = 2.0 * mf;

    // Even step
    let num = mf * (bb - mf) * xx / ((qam + m2) * (aa + m2));
    d = 1.0 + num * d;
    if (abs(d) < FPMIN) d = FPMIN;
    c = 1.0 + num / c;
    if (abs(c) < FPMIN) c = FPMIN;
    d = 1.0 / d;
    h *= d * c;

    // Odd step
    num = -(aa + mf) * (qab + mf) * xx / ((aa + m2) * (qap + m2));
    d = 1.0 + num * d;
    if (abs(d) < FPMIN) d = FPMIN;
    c = 1.0 + num / c;
    if (abs(c) < FPMIN) c = FPMIN;
    d = 1.0 / d;
    let del = d * c;
    h *= del;

    if (abs(del - 1.0) <= CF_EPS) break;
    m += 1;
  }

  let res = exp(logBt + log(h / aa)) if logBt < -700.0 else (exp(logBt) * h / aa);
  if (res < 0.0) res = 0.0;
  if (res > 1.0) res = 1.0;
  return (1.0 - res) if flip else res;
}

// ---------------------------------------------------------------------------
// Continuous & Discrete Probability Distributions
// ---------------------------------------------------------------------------

// Normal (Gaussian) probability density function.
@no_alloc
export function normalPdf(x: f64, mu: f64, sigma: f64): f64 {
  if (isNaN(x) || isNaN(mu) || isNaN(sigma) || sigma <= 0.0) return 0.0 / 0.0;
  let z = (x - mu) / sigma;
  return (INV_SQRT_2PI / sigma) * exp(-0.5 * z * z);
}

// Normal (Gaussian) cumulative distribution function.
@no_alloc
export function normalCdf(x: f64, mu: f64, sigma: f64): f64 {
  if (isNaN(x) || isNaN(mu) || isNaN(sigma) || sigma <= 0.0) return 0.0 / 0.0;
  let z = (x - mu) / sigma;
  return 0.5 * erfc(-z * INV_SQRT2);
}

// Normal quantile (inverse CDF) via Acklam's rational approximation + 1 Halley step.
@no_alloc
export function normalQuantile(p: f64, mu: f64, sigma: f64): f64 {
  if (isNaN(p) || isNaN(mu) || isNaN(sigma) || sigma <= 0.0 || p < 0.0 || p > 1.0) {
    return 0.0 / 0.0;
  }
  let inf = 1.0 / 0.0;
  if (p == 0.0) return -inf;
  if (p == 1.0) return inf;
  if (p == 0.5) return mu;

  let plow = 0.02425;
  let phigh = 1.0 - plow;
  let z = 0.0;

  if (p < plow) {
    let q = sqrt(-2.0 * log(p));
    let num = ((((-7.784894002430293e-03 * q - 3.223964580411365e-01) * q
      - 2.400758277161838e+00) * q - 2.549732539343734e+00) * q
      + 4.374664141464968e+00) * q + 2.938163982698783e+00;
    let den = (((7.784695709041462e-03 * q + 3.224671290700398e-01) * q
      + 2.445134137142996e+00) * q + 3.754408661907416e+00) * q + 1.0;
    z = num / den;
  } else if (p <= phigh) {
    let q = p - 0.5;
    let r = q * q;
    let num = (((((-3.969683028665376e+01 * r + 2.209460984245205e+02) * r
      - 2.759285104469687e+02) * r + 1.383577518672690e+02) * r
      - 3.066479806614716e+01) * r + 2.506628277459239e+00) * q;
    let den = ((((-5.447609879822406e+01 * r + 1.615858368580409e+02) * r
      - 1.556989798598866e+02) * r + 6.680131188771972e+01) * r
      - 1.328068155288572e+01) * r + 1.0;
    z = num / den;
  } else {
    let q = sqrt(-2.0 * log1p(-p));
    let num = ((((-7.784894002430293e-03 * q - 3.223964580411365e-01) * q
      - 2.400758277161838e+00) * q - 2.549732539343734e+00) * q
      + 4.374664141464968e+00) * q + 2.938163982698783e+00;
    let den = (((7.784695709041462e-03 * q + 3.224671290700398e-01) * q
      + 2.445134137142996e+00) * q + 3.754408661907416e+00) * q + 1.0;
    z = -num / den;
  }

  // 1 Halley refinement step using tail-accurate erfc
  if (abs(z) < 37.0) {
    let e = (0.5 * erfc(-z * INV_SQRT2) - p) if p <= 0.5 else ((1.0 - p) - 0.5 * erfc(z * INV_SQRT2));
    let u = e * SQRT_2PI * exp(0.5 * z * z);
    z = z - u / (1.0 + 0.5 * z * u);
  }

  return mu + sigma * z;
}

// Student's t probability density function.
@no_alloc
export function studentTPdf(x: f64, df: f64): f64 {
  if (isNaN(x) || isNaN(df) || df <= 0.0) return 0.0 / 0.0;
  if (abs(x) == 1.0 / 0.0) return 0.0;
  let logC = lgamma(0.5 * (df + 1.0)) - lgamma(0.5 * df) - 0.5 * log(df * PI);
  return exp(logC - 0.5 * (df + 1.0) * log1p((x * x) / df));
}

// Student's t upper tail probability `P(T >= x)` for `x >= 0`.
@no_alloc
function studentTUpperTail(x: f64, df: f64): f64 {
  if (x == 0.0) return 0.5;
  let s = x / sqrt(df);
  let t = 1.0 / (1.0 + s * s);
  return 0.5 * betaIncI(t, 0.5 * df, 0.5);
}

// Student's t cumulative distribution function.
@no_alloc
export function studentTCdf(x: f64, df: f64): f64 {
  if (isNaN(x) || isNaN(df) || df <= 0.0) return 0.0 / 0.0;
  let inf = 1.0 / 0.0;
  if (x == -inf) return 0.0;
  if (x == inf) return 1.0;
  if (x == 0.0) return 0.5;
  let tail = studentTUpperTail(abs(x), df);
  return (1.0 - tail) if x > 0.0 else tail;
}

// Student's t quantile (inverse CDF) via exact closed forms (df=1,2) and safeguarded Newton-bisection.
@no_alloc
export function studentTQuantile(p: f64, df: f64): f64 {
  if (isNaN(p) || isNaN(df) || df <= 0.0 || p < 0.0 || p > 1.0) return 0.0 / 0.0;
  let inf = 1.0 / 0.0;
  if (p == 0.0) return -inf;
  if (p == 1.0) return inf;
  if (p == 0.5) return 0.0;

  let neg = p < 0.5;
  let q = p if neg else (1.0 - p);

  // Exact closed forms for Cauchy (df = 1) and df = 2
  if (df == 1.0) {
    let x = 1.0 / tan(PI * q);
    return -x if neg else x;
  }
  if (df == 2.0) {
    let x = (1.0 - 2.0 * q) / sqrt(2.0 * q * (1.0 - q));
    return -x if neg else x;
  }

  let x = abs(normalQuantile(q, 0.0, 1.0));
  if (x < 0.1) x = 0.1;
  let lo = 0.0;
  let hi = max(1.0, x * 2.0);
  while (studentTUpperTail(hi, df) > q && hi < 1.0e100) {
    lo = hi;
    hi *= 2.0;
  }
  if (x <= lo || x >= hi) x = 0.5 * (lo + hi);

  let tol = 1.0e-15 * q;
  let i = 0;
  while (i < 100) {
    let err = studentTUpperTail(x, df) - q;
    if (err > 0.0) {
      lo = x;
    } else {
      hi = x;
    }
    if (abs(err) <= tol || (hi - lo) <= 1.0e-14 * max(1.0, x)) break;
    let pdf = studentTPdf(x, df);
    let xNext = (x + err / pdf) if pdf > 0.0 else (0.5 * (lo + hi));
    if (isNaN(xNext) || xNext <= lo || xNext >= hi) {
      xNext = 0.5 * (lo + hi);
    }
    if (xNext == x) break;
    x = xNext;
    i += 1;
  }

  return -x if neg else x;
}

// Chi-square probability density function.
@no_alloc
export function chiSquarePdf(x: f64, df: f64): f64 {
  if (isNaN(x) || isNaN(df) || df <= 0.0) return 0.0 / 0.0;
  if (x < 0.0) return 0.0;
  let inf = 1.0 / 0.0;
  if (x == inf) return 0.0;
  if (x == 0.0) {
    if (df < 2.0) return inf;
    if (df == 2.0) return 0.5;
    return 0.0;
  }
  let k = 0.5 * df;
  return exp((k - 1.0) * log(x) - 0.5 * x - k * LN2 - lgamma(k));
}

// Chi-square cumulative distribution function.
@no_alloc
export function chiSquareCdf(x: f64, df: f64): f64 {
  if (isNaN(x) || isNaN(df) || df <= 0.0) return 0.0 / 0.0;
  if (x <= 0.0) return 0.0;
  if (x == 1.0 / 0.0) return 1.0;
  return gammaIncLowerP(0.5 * df, 0.5 * x);
}

// Chi-square quantile (inverse CDF) via Wilson-Hilferty start + safeguarded Newton-bisection.
@no_alloc
export function chiSquareQuantile(p: f64, df: f64): f64 {
  if (isNaN(p) || isNaN(df) || df <= 0.0 || p < 0.0 || p > 1.0) return 0.0 / 0.0;
  if (p == 0.0) return 0.0;
  if (p == 1.0) return 1.0 / 0.0;
  if (df == 2.0) return -2.0 * log1p(-p);

  let z = normalQuantile(p, 0.0, 1.0);
  let d9 = 2.0 / (9.0 * df);
  let t = 1.0 - d9 + z * sqrt(d9);
  let x = (df * t * t * t) if t > 0.0 else (0.01 * df);
  if (x <= 0.0) x = 1.0e-4 * df;

  let useUpper = p > 0.5;
  let target = (1.0 - p) if useUpper else p;
  let halfDf = 0.5 * df;

  let lo = 0.0;
  let hi = max(1.0, max(df, x) * 2.0);
  if (useUpper) {
    while (gammaIncUpperQ(halfDf, 0.5 * hi) > target && hi < 1.0e100) {
      lo = hi;
      hi *= 2.0;
    }
  } else {
    while (gammaIncLowerP(halfDf, 0.5 * hi) < target && hi < 1.0e100) {
      lo = hi;
      hi *= 2.0;
    }
  }
  if (x <= lo || x >= hi) x = 0.5 * (lo + hi);

  let tol = 1.0e-15 * target;
  let i = 0;
  while (i < 100) {
    let err = (gammaIncUpperQ(halfDf, 0.5 * x) - target) if useUpper else (gammaIncLowerP(halfDf, 0.5 * x) - target);
    if (useUpper) {
      if (err > 0.0) lo = x; else hi = x;
    } else {
      if (err < 0.0) lo = x; else hi = x;
    }
    if (abs(err) <= tol || (hi - lo) <= 1.0e-14 * max(1.0, x)) break;
    let pdf = chiSquarePdf(x, df);
    let xNext = (0.5 * (lo + hi));
    if (pdf > 0.0) {
      xNext = (x + err / pdf) if useUpper else (x - err / pdf);
    }
    if (isNaN(xNext) || xNext <= lo || xNext >= hi) {
      xNext = 0.5 * (lo + hi);
    }
    if (xNext == x) break;
    x = xNext;
    i += 1;
  }

  return x;
}

// Exponential probability density function (rate parameterization).
@no_alloc
export function expPdf(x: f64, rate: f64): f64 {
  if (isNaN(x) || isNaN(rate) || rate <= 0.0) return 0.0 / 0.0;
  if (x < 0.0) return 0.0;
  return rate * exp(-rate * x);
}

// Exponential cumulative distribution function (rate parameterization).
@no_alloc
export function expCdf(x: f64, rate: f64): f64 {
  if (isNaN(x) || isNaN(rate) || rate <= 0.0) return 0.0 / 0.0;
  if (x <= 0.0) return 0.0;
  return -expm1(-rate * x);
}

// Exponential quantile (inverse CDF, rate parameterization).
@no_alloc
export function expQuantile(p: f64, rate: f64): f64 {
  if (isNaN(p) || isNaN(rate) || rate <= 0.0 || p < 0.0 || p > 1.0) return 0.0 / 0.0;
  if (p == 0.0) return 0.0;
  if (p == 1.0) return 1.0 / 0.0;
  return -log1p(-p) / rate;
}

// Gamma probability density function (shape, rate parameterization).
@no_alloc
export function gammaPdf(x: f64, shape: f64, rate: f64): f64 {
  if (isNaN(x) || isNaN(shape) || isNaN(rate) || shape <= 0.0 || rate <= 0.0) return 0.0 / 0.0;
  if (x < 0.0) return 0.0;
  let inf = 1.0 / 0.0;
  if (x == inf) return 0.0;
  if (x == 0.0) {
    if (shape < 1.0) return inf;
    if (shape == 1.0) return rate;
    return 0.0;
  }
  return exp(shape * log(rate) + (shape - 1.0) * log(x) - rate * x - lgamma(shape));
}

// Gamma cumulative distribution function (shape, rate parameterization).
@no_alloc
export function gammaCdf(x: f64, shape: f64, rate: f64): f64 {
  if (isNaN(x) || isNaN(shape) || isNaN(rate) || shape <= 0.0 || rate <= 0.0) return 0.0 / 0.0;
  if (x <= 0.0) return 0.0;
  if (x == 1.0 / 0.0) return 1.0;
  return gammaIncLowerP(shape, rate * x);
}

// Beta probability density function.
@no_alloc
export function betaPdf(x: f64, a: f64, b: f64): f64 {
  if (isNaN(x) || isNaN(a) || isNaN(b) || a <= 0.0 || b <= 0.0) return 0.0 / 0.0;
  if (x < 0.0 || x > 1.0) return 0.0;
  let inf = 1.0 / 0.0;
  if (x == 0.0) {
    if (a < 1.0) return inf;
    if (a == 1.0) return b;
    return 0.0;
  }
  if (x == 1.0) {
    if (b < 1.0) return inf;
    if (b == 1.0) return a;
    return 0.0;
  }
  return exp((a - 1.0) * log(x) + (b - 1.0) * log1p(-x) - lbeta(a, b));
}

// Beta cumulative distribution function.
@no_alloc
export function betaCdf(x: f64, a: f64, b: f64): f64 {
  if (isNaN(x) || isNaN(a) || isNaN(b) || a <= 0.0 || b <= 0.0) return 0.0 / 0.0;
  if (x <= 0.0) return 0.0;
  if (x >= 1.0) return 1.0;
  return betaIncI(x, a, b);
}

// Poisson probability mass function `P(X = k)`.
@no_alloc
export function poissonPmf(k: i64, lambda: f64): f64 {
  if (isNaN(lambda) || lambda < 0.0) return 0.0 / 0.0;
  if (k < 0) return 0.0;
  if (lambda == 0.0) return 1.0 if k == 0 else 0.0;
  if (lambda == 1.0 / 0.0) return 0.0;
  let kf = k as f64;
  return exp(kf * log(lambda) - lambda - lgamma(kf + 1.0));
}

// Poisson cumulative distribution function `P(X <= k) = Q(k + 1, lambda)`.
@no_alloc
export function poissonCdf(k: i64, lambda: f64): f64 {
  if (isNaN(lambda) || lambda < 0.0) return 0.0 / 0.0;
  if (k < 0) return 0.0;
  if (lambda == 0.0) return 1.0;
  if (lambda == 1.0 / 0.0) return 0.0;
  return gammaIncUpperQ((k as f64) + 1.0, lambda);
}

// Binomial probability mass function `P(X = k)` for `X ~ Bin(n, p)`.
@no_alloc
export function binomialPmf(k: i64, n: i64, p: f64): f64 {
  if (isNaN(p) || n < 0 || p < 0.0 || p > 1.0) return 0.0 / 0.0;
  if (k < 0 || k > n) return 0.0;
  if (p == 0.0) return 1.0 if k == 0 else 0.0;
  if (p == 1.0) return 1.0 if k == n else 0.0;
  let nf = n as f64;
  let kf = k as f64;
  let nkf = (n - k) as f64;
  let logComb = lgamma(nf + 1.0) - lgamma(kf + 1.0) - lgamma(nkf + 1.0);
  return exp(logComb + kf * log(p) + nkf * log1p(-p));
}

// Binomial cumulative distribution function `P(X <= k) = I_{1-p}(n - k, k + 1)`.
@no_alloc
export function binomialCdf(k: i64, n: i64, p: f64): f64 {
  if (isNaN(p) || n < 0 || p < 0.0 || p > 1.0) return 0.0 / 0.0;
  if (k < 0) return 0.0;
  if (k >= n) return 1.0;
  if (p == 0.0) return 1.0;
  if (p == 1.0) return 0.0;
  return betaIncI(1.0 - p, (n - k) as f64, (k as f64) + 1.0);
}

// ---------------------------------------------------------------------------
// Non-Parametric Quantiles (Deterministic Iterative Heapsort)
// ---------------------------------------------------------------------------

@no_alloc
function siftDown(arr: f64*, start: isize, end: isize): void {
  let root = start;
  while (true) {
    let child = 2 * root + 1;
    if (child >= end) break;
    if (child + 1 < end && arr[child] < arr[child + 1]) {
      child += 1;
    }
    if (arr[root] >= arr[child]) break;
    let tmp = arr[root];
    arr[root] = arr[child];
    arr[child] = tmp;
    root = child;
  }
}

@no_alloc
function heapSortF64(arr: f64*, n: isize): void {
  if (n <= 1) return;
  let start = (n - 2) / 2;
  while (start >= 0) {
    siftDown(arr, start, n);
    start -= 1;
  }
  let end = n - 1;
  while (end > 0) {
    let tmp = arr[0];
    arr[0] = arr[end];
    arr[end] = tmp;
    siftDown(arr, 0, end);
    end -= 1;
  }
}

@no_alloc
function sortedQuantileType7(sorted: f64*, n: isize, p: f64): f64 {
  let pos = p * ((n - 1) as f64);
  let lo = floor(pos) as isize;
  let hi = lo + 1;
  if (hi >= n) return sorted[n - 1];
  let frac = pos - (lo as f64);
  return sorted[lo] + frac * (sorted[hi] - sorted[lo]);
}

@no_alloc
function copyAndSortF64(data: f64*, scratch: f64*, n: isize): bool {
  let i: isize = 0;
  while (i < n) {
    let v = data[i];
    if (isNaN(v)) return false;
    scratch[i] = v;
    i += 1;
  }
  heapSortF64(scratch, n);
  return true;
}

// Empirical quantile using R type-7 / NumPy `linear` interpolation.
// Copies `data[0..n]` into caller-provided `scratch[0..n]` and sorts via iterative heapsort.
@no_alloc
export function quantileF64(data: f64*, scratch: f64*, n: isize, p: f64): f64 {
  if (n <= 0 || isNaN(p) || p < 0.0 || p > 1.0) return 0.0 / 0.0;
  if (n == 1) return data[0];
  if (!copyAndSortF64(data, scratch, n)) return 0.0 / 0.0;
  return sortedQuantileType7(scratch, n, p);
}

// Sample median (50th percentile) using caller-provided `scratch[0..n]`.
@no_alloc
export function medianF64(data: f64*, scratch: f64*, n: isize): f64 {
  return quantileF64(data, scratch, n, 0.5);
}

// Interquartile range (`Q75 - Q25`) using caller-provided `scratch[0..n]`.
@no_alloc
export function iqrF64(data: f64*, scratch: f64*, n: isize): f64 {
  if (n <= 0) return 0.0 / 0.0;
  if (n == 1) return (0.0 / 0.0) if isNaN(data[0]) else 0.0;
  if (!copyAndSortF64(data, scratch, n)) return 0.0 / 0.0;
  return sortedQuantileType7(scratch, n, 0.75) - sortedQuantileType7(scratch, n, 0.25);
}

// ---------------------------------------------------------------------------
// Hypothesis Tests
// ---------------------------------------------------------------------------

export struct TTestResult {
  tStat: f64;
  df: f64;
  pValue: f64;
}

export struct ChiSquareTestResult {
  chi2Stat: f64;
  df: f64;
  pValue: f64;
}

@no_alloc
function sampleMeanF64(data: f64*, n: isize): f64 {
  let sum = 0.0;
  let i: isize = 0;
  while (i < n) {
    let v = data[i];
    if (isNaN(v)) return 0.0 / 0.0;
    sum += v;
    i += 1;
  }
  return sum / (n as f64);
}

@no_alloc
function sampleVarFromMeanF64(data: f64*, n: isize, mean: f64): f64 {
  let acc = 0.0;
  let i: isize = 0;
  while (i < n) {
    let d = data[i] - mean;
    acc += d * d;
    i += 1;
  }
  return acc / ((n - 1) as f64);
}

// One-sample Student's t-test against hypothesized mean `mu0` (two-sided p-value).
@no_alloc
export function oneSampleTTest(data: f64*, n: isize, mu0: f64): TTestResult {
  let nan = 0.0 / 0.0;
  if (n < 2 || isNaN(mu0)) return TTestResult { tStat: nan, df: nan, pValue: nan };
  let mean = sampleMeanF64(data, n);
  if (isNaN(mean)) return TTestResult { tStat: nan, df: nan, pValue: nan };
  let s2 = sampleVarFromMeanF64(data, n, mean);
  let df = (n - 1) as f64;
  let se = sqrt(s2 / (n as f64));
  if (se == 0.0) {
    if (mean == mu0) return TTestResult { tStat: 0.0, df: df, pValue: 1.0 };
    let inf = 1.0 / 0.0;
    return TTestResult { tStat: inf if mean > mu0 else -inf, df: df, pValue: 0.0 };
  }
  let t = (mean - mu0) / se;
  let p = 2.0 * studentTUpperTail(abs(t), df);
  return TTestResult { tStat: t, df: df, pValue: p };
}

// Two-sample Welch's t-test with Welch-Satterthwaite degrees of freedom (two-sided p-value).
@no_alloc
export function twoSampleWelchTTest(a: f64*, na: isize, b: f64*, nb: isize): TTestResult {
  let nan = 0.0 / 0.0;
  if (na < 2 || nb < 2) return TTestResult { tStat: nan, df: nan, pValue: nan };
  let ma = sampleMeanF64(a, na);
  let mb = sampleMeanF64(b, nb);
  if (isNaN(ma) || isNaN(mb)) return TTestResult { tStat: nan, df: nan, pValue: nan };
  let va = sampleVarFromMeanF64(a, na, ma);
  let vb = sampleVarFromMeanF64(b, nb, mb);
  let ea = va / (na as f64);
  let eb = vb / (nb as f64);
  let denom = ea + eb;
  if (denom == 0.0) {
    if (ma == mb) return TTestResult { tStat: 0.0, df: (na + nb - 2) as f64, pValue: 1.0 };
    let inf = 1.0 / 0.0;
    return TTestResult { tStat: inf if ma > mb else -inf, df: nan, pValue: 0.0 };
  }
  let t = (ma - mb) / sqrt(denom);
  let dfDen = (ea * ea) / ((na - 1) as f64) + (eb * eb) / ((nb - 1) as f64);
  let df = (denom * denom) / dfDen;
  let p = 2.0 * studentTUpperTail(abs(t), df);
  return TTestResult { tStat: t, df: df, pValue: p };
}

// Pearson's chi-square goodness-of-fit test (`df = k - 1`).
@no_alloc
export function chiSquareGofTest(observed: f64*, expected: f64*, k: isize): ChiSquareTestResult {
  let nan = 0.0 / 0.0;
  if (k < 2) return ChiSquareTestResult { chi2Stat: nan, df: nan, pValue: nan };
  let chi2 = 0.0;
  let i: isize = 0;
  while (i < k) {
    let o = observed[i];
    let e = expected[i];
    if (isNaN(o) || isNaN(e) || e <= 0.0 || o < 0.0) {
      return ChiSquareTestResult { chi2Stat: nan, df: nan, pValue: nan };
    }
    let d = o - e;
    chi2 += (d * d) / e;
    i += 1;
  }
  let df = (k - 1) as f64;
  let p = gammaIncUpperQ(0.5 * df, 0.5 * chi2);
  return ChiSquareTestResult { chi2Stat: chi2, df: df, pValue: p };
}
