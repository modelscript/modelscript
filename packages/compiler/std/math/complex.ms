// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Complex64 (f64 real/imag) value type & phasor math for PSS/E & Fortran.
import { cosApprox, expApprox, sinApprox } from "./ad-dual-unboxed";
import { sqrtF64 } from "./elementary";

export struct Complex64 {
  re: f64;
  im: f64;
}

export fn cxNew(re: f64, im: f64): Complex64 {
  return Complex64 { re: re, im: im };
}

export fn cxAdd(a: Complex64, b: Complex64): Complex64 {
  return Complex64 { re: a.re + b.re, im: a.im + b.im };
}

export fn cxSub(a: Complex64, b: Complex64): Complex64 {
  return Complex64 { re: a.re - b.re, im: a.im - b.im };
}

export fn cxMul(a: Complex64, b: Complex64): Complex64 {
  return Complex64 {
    re: a.re * b.re - a.im * b.im,
    im: a.re * b.im + a.im * b.re,
  };
}

export fn cxDiv(a: Complex64, b: Complex64): Complex64 {
  let denom: f64 = b.re * b.re + b.im * b.im;
  if (denom == 0.0) return Complex64 { re: 0.0, im: 0.0 };
  return Complex64 {
    re: (a.re * b.re + a.im * b.im) / denom,
    im: (a.im * b.re - a.re * b.im) / denom,
  };
}

export fn cxConj(a: Complex64): Complex64 {
  return Complex64 { re: a.re, im: -a.im };
}

export fn cxNormSq(a: Complex64): f64 {
  return a.re * a.re + a.im * a.im;
}

export fn cxAbs(a: Complex64): f64 {
  return sqrtF64(a.re * a.re + a.im * a.im);
}

export fn cxPolar(mag: f64, angleRad: f64): Complex64 {
  return Complex64 {
    re: mag * cosApprox(angleRad),
    im: mag * sinApprox(angleRad),
  };
}

export fn cxExp(a: Complex64): Complex64 {
  let ea: f64 = expApprox(a.re);
  return Complex64 {
    re: ea * cosApprox(a.im),
    im: ea * sinApprox(a.im),
  };
}

export fn Complex64__opAdd(a: Complex64, b: Complex64): Complex64 { return cxAdd(a, b); }
export fn Complex64__opSub(a: Complex64, b: Complex64): Complex64 { return cxSub(a, b); }
export fn Complex64__opMul(a: Complex64, b: Complex64): Complex64 { return cxMul(a, b); }
export fn Complex64__opDiv(a: Complex64, b: Complex64): Complex64 { return cxDiv(a, b); }
