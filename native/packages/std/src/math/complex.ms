// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation double-precision complex numbers (`Complex`).
// All constructors and methods are `@effects(no_alloc)` and bare-metal safe.
import { abs, atan2, cos, exp, hypot, sin, sqrt } from "@modelscript/std/core/math";

export struct Complex {
  re: f64;
  im: f64;

  static zero(): Complex {
    return Complex { re: 0.0, im: 0.0 };
  }

  static fromPolar(r: f64, theta: f64): Complex {
    return Complex { re: r * cos(theta), im: r * sin(theta) };
  }

  add(other: Complex): Complex {
    return Complex { re: this.re + other.re, im: this.im + other.im };
  }

  sub(other: Complex): Complex {
    return Complex { re: this.re - other.re, im: this.im - other.im };
  }

  mul(other: Complex): Complex {
    return Complex {
      re: this.re * other.re - this.im * other.im,
      im: this.re * other.im + this.im * other.re,
    };
  }

  // Overflow-safe complex division using Smith's formula.
  div(other: Complex): Complex {
    let a = this.re;
    let b = this.im;
    let c = other.re;
    let d = other.im;
    if (abs(c) >= abs(d)) {
      let r = d / c;
      let denom = c + d * r;
      return Complex {
        re: (a + b * r) / denom,
        im: (b - a * r) / denom,
      };
    }
    let r = c / d;
    let denom = d + c * r;
    return Complex {
      re: (a * r + b) / denom,
      im: (b * r - a) / denom,
    };
  }

  scale(s: f64): Complex {
    return Complex { re: this.re * s, im: this.im * s };
  }

  conj(): Complex {
    return Complex { re: this.re, im: -this.im };
  }

  normSq(): f64 {
    return this.re * this.re + this.im * this.im;
  }

  abs(): f64 {
    return hypot(this.re, this.im);
  }

  arg(): f64 {
    return atan2(this.im, this.re);
  }

  exp(): Complex {
    let e = exp(this.re);
    return Complex { re: e * cos(this.im), im: e * sin(this.im) };
  }

  // Principal square root avoiding catastrophic cancellation.
  sqrt(): Complex {
    let a = this.re;
    let b = this.im;
    if (a == 0.0 && b == 0.0) {
      return Complex.zero();
    }
    let mag = hypot(a, b);
    if (a >= 0.0) {
      let r = sqrt(0.5 * (mag + a));
      return Complex { re: r, im: b / (2.0 * r) };
    }
    let imMag = sqrt(0.5 * (mag - a));
    let im = -imMag if b < 0.0 else imMag;
    return Complex { re: b / (2.0 * im), im: im };
  }

  // Integer exponentiation via repeated squaring (handles negative exponents).
  powInt(n: i32): Complex {
    let neg = n < 0;
    let e: u64 = (-(n as i64)) as u64 if neg else (n as u64);
    let result = Complex { re: 1.0, im: 0.0 };
    let base = Complex { re: this.re, im: this.im };
    while (e > (0 as u64)) {
      if ((e & (1 as u64)) != (0 as u64)) {
        result = result.mul(base);
      }
      e = e >> (1 as u64);
      if (e > (0 as u64)) {
        base = base.mul(base);
      }
    }
    if (neg) {
      return Complex { re: 1.0, im: 0.0 }.div(result);
    }
    return result;
  }
}
