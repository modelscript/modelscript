// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Complex64 (f64 real/imag) value type & phasor math for PSS/E & Fortran.
import { cosF64, expF64, sinF64, sqrtF64 } from "./elementary";

export struct Complex64 {
  re: f64;
  im: f64;

  add(b: Complex64): Complex64 {
    return Complex64 { re: this.re + b.re, im: this.im + b.im };
  }

  sub(b: Complex64): Complex64 {
    return Complex64 { re: this.re - b.re, im: this.im - b.im };
  }

  mul(b: Complex64): Complex64 {
    return Complex64 {
      re: this.re * b.re - this.im * b.im,
      im: this.re * b.im + this.im * b.re,
    };
  }

  div(b: Complex64): Complex64 {
    let denom: f64 = b.re * b.re + b.im * b.im;
    if (denom == 0.0) return Complex64 { re: 0.0, im: 0.0 };
    return Complex64 {
      re: (this.re * b.re + this.im * b.im) / denom,
      im: (this.im * b.re - this.re * b.im) / denom,
    };
  }

  conj(): Complex64 {
    return Complex64 { re: this.re, im: -this.im };
  }

  normSq(): f64 {
    return this.re * this.re + this.im * this.im;
  }

  abs(): f64 {
    return sqrtF64(this.re * this.re + this.im * this.im);
  }

  exp(): Complex64 {
    let ea: f64 = expF64(this.re);
    return Complex64 {
      re: ea * cosF64(this.im),
      im: ea * sinF64(this.im),
    };
  }
}

export function cxNew(re: f64, im: f64): Complex64 {
  return Complex64 { re: re, im: im };
}

export function cxAdd(a: Complex64, b: Complex64): Complex64 {
  return a.add(b);
}

export function cxSub(a: Complex64, b: Complex64): Complex64 {
  return a.sub(b);
}

export function cxMul(a: Complex64, b: Complex64): Complex64 {
  return a.mul(b);
}

export function cxDiv(a: Complex64, b: Complex64): Complex64 {
  return a.div(b);
}

export function cxConj(a: Complex64): Complex64 {
  return a.conj();
}

export function cxNormSq(a: Complex64): f64 {
  return a.normSq();
}

export function cxAbs(a: Complex64): f64 {
  return a.abs();
}

export function cxPolar(mag: f64, angleRad: f64): Complex64 {
  return Complex64 {
    re: mag * cosF64(angleRad),
    im: mag * sinF64(angleRad),
  };
}

export function cxExp(a: Complex64): Complex64 {
  return a.exp();
}

export function Complex64__opAdd(a: Complex64, b: Complex64): Complex64 { return cxAdd(a, b); }
export function Complex64__opSub(a: Complex64, b: Complex64): Complex64 { return cxSub(a, b); }
export function Complex64__opMul(a: Complex64, b: Complex64): Complex64 { return cxMul(a, b); }
export function Complex64__opDiv(a: Complex64, b: Complex64): Complex64 { return cxDiv(a, b); }
