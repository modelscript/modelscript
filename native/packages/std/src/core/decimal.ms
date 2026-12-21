// SPDX-License-Identifier: AGPL-3.0-or-later
// Arbitrary-scale base-10 fixed-point decimal (`@modelscript/std/core/decimal`).
// Representation: value = `coeff * 10^(-scale)` with `scale >= 0`, reusing `BigInt`.
import { BigInt } from "./bigint";
import { Error, ErrorKind } from "./error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function bufByteAt(b: ByteBuffer, idx: isize): u8 {
  unsafe {
    return b.data[idx];
  }
}

function pow10BigInt(exp: i32): BigInt {
  if (exp <= 0) return BigInt.fromI64(1 as i64);
  let result = BigInt.fromI64(1 as i64);
  let base = BigInt.fromI64(10 as i64);
  let e = exp;
  while (e > 0) {
    if ((e & 1) != 0) {
      result = result.mul(base);
    }
    e = e >> 1;
    if (e > 0) {
      base = base.mul(base);
    }
  }
  return result;
}

export class Decimal {
  coeff: BigInt;
  scale: i32;

  constructor(coeff: BigInt, scale: i32) {
    if (coeff.isZero()) {
      this.coeff = BigInt.zero();
      this.scale = 0;
    } else if (scale < 0) {
      this.coeff = coeff.mul(pow10BigInt(-scale));
      this.scale = 0;
    } else {
      this.coeff = coeff;
      this.scale = scale;
    }
  }

  static zero(): Decimal {
    return new Decimal(BigInt.zero(), 0);
  }

  static fromI64(value: i64): Decimal {
    return new Decimal(BigInt.fromI64(value), 0);
  }

  static fromString(text: String): Decimal throws Error {
    let n = text.len;
    if (n <= 0) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("decimal: empty string" as usize));
    }
    let i: isize = 0;
    let neg = false;
    if (strByteAt(text, 0) == 45u8) {
      neg = true;
      i = 1;
    } else if (strByteAt(text, 0) == 43u8) {
      i = 1;
    }
    if (i >= n) {
      throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("decimal: missing digits" as usize));
    }

    let digitsBuf = new ByteBuffer(n + 2);
    if (neg) digitsBuf.writeByte(45);

    let sawDigit = false;
    let sawDot = false;
    let fracDigits: i32 = 0;

    while (i < n) {
      let c = strByteAt(text, i);
      if (c >= 48u8 && c <= 57u8) {
        sawDigit = true;
        digitsBuf.writeByte(c as i32);
        if (sawDot) fracDigits += 1;
        i += 1;
      } else if (c == 46u8 && !sawDot) {
        sawDot = true;
        i += 1;
      } else if (c == 101u8 || c == 69u8) {
        break;
      } else {
        throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("decimal: invalid character" as usize));
      }
    }

    if (!sawDigit) {
      throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("decimal: missing digits" as usize));
    }

    let expVal: i32 = 0;
    if (i < n && (strByteAt(text, i) == 101u8 || strByteAt(text, i) == 69u8)) {
      i += 1;
      let expNeg = false;
      if (i < n && strByteAt(text, i) == 45u8) {
        expNeg = true;
        i += 1;
      } else if (i < n && strByteAt(text, i) == 43u8) {
        i += 1;
      }
      let sawExpDigit = false;
      while (i < n) {
        let c = strByteAt(text, i);
        if (c < 48u8 || c > 57u8) {
          throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("decimal: invalid exponent" as usize));
        }
        sawExpDigit = true;
        if (expVal < 1000000) {
          expVal = expVal * 10 + ((c - 48u8) as i32);
        }
        i += 1;
      }
      if (!sawExpDigit) {
        throw Error.withMessage(ErrorKind.InvalidInput, i as i32, String.fromCString("decimal: missing exponent digits" as usize));
      }
      if (expNeg) expVal = -expVal;
    }

    let coeff = BigInt.fromString(digitsBuf.toView());
    if (coeff.isZero()) return Decimal.zero();

    let effScale = fracDigits - expVal;
    if (effScale < 0) {
      return new Decimal(coeff.mul(pow10BigInt(-effScale)), 0);
    }
    return new Decimal(coeff, effScale);
  }

  isZero(): bool {
    return this.coeff.isZero();
  }

  neg(): Decimal {
    if (this.isZero()) return Decimal.zero();
    return new Decimal(this.coeff.neg(), this.scale);
  }

  abs(): Decimal {
    if (this.isZero()) return Decimal.zero();
    if (this.coeff.sign > 0) return this;
    return new Decimal(this.coeff.abs(), this.scale);
  }

  compare(other: Decimal): i32 {
    if (this.isZero() && other.isZero()) return 0;
    if (this.scale == other.scale) return this.coeff.compare(other.coeff);
    if (this.scale < other.scale) {
      let scaled = this.coeff.mul(pow10BigInt(other.scale - this.scale));
      return scaled.compare(other.coeff);
    }
    let scaledOther = other.coeff.mul(pow10BigInt(this.scale - other.scale));
    return this.coeff.compare(scaledOther);
  }

  equals(other: Decimal): bool {
    return this.compare(other) == 0;
  }

  add(other: Decimal): Decimal {
    if (this.isZero()) return other;
    if (other.isZero()) return this;
    if (this.scale == other.scale) {
      return new Decimal(this.coeff.add(other.coeff), this.scale);
    }
    if (this.scale < other.scale) {
      let scaled = this.coeff.mul(pow10BigInt(other.scale - this.scale));
      return new Decimal(scaled.add(other.coeff), other.scale);
    }
    let scaledOther = other.coeff.mul(pow10BigInt(this.scale - other.scale));
    return new Decimal(this.coeff.add(scaledOther), this.scale);
  }

  sub(other: Decimal): Decimal {
    if (other.isZero()) return this;
    return this.add(other.neg());
  }

  mul(other: Decimal): Decimal {
    if (this.isZero() || other.isZero()) return Decimal.zero();
    return new Decimal(this.coeff.mul(other.coeff), this.scale + other.scale);
  }

  // Divides `this` by `other`, rounded half-away-from-zero to `scale` fractional digits.
  div(other: Decimal, scale: i32 = 12): Decimal throws Error {
    if (other.isZero()) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("decimal: division by zero" as usize));
    }
    if (this.isZero()) return Decimal.zero();
    let targetScale = scale if scale > 0 else 0;
    let isNeg = (this.coeff.sign != other.coeff.sign);
    let num = this.coeff.abs();
    let den = other.coeff.abs();
    let exp = other.scale - this.scale + targetScale;
    if (exp > 0) {
      num = num.mul(pow10BigInt(exp));
    } else if (exp < 0) {
      den = den.mul(pow10BigInt(-exp));
    }
    let q = num.div(den);
    let r = num.rem(den);
    if (!r.isZero()) {
      let twiceR = r.add(r);
      if (twiceR.compare(den) >= 0) {
        q = q.add(BigInt.fromI64(1 as i64));
      }
    }
    if (q.isZero()) return Decimal.zero();
    return new Decimal(q.neg() if isNeg else q, targetScale);
  }

  // Rounds half-away-from-zero to `targetScale` fractional digits (negative values clamp to 0).
  round(targetScale: i32): Decimal {
    let ts = targetScale if targetScale > 0 else 0;
    if (this.isZero()) return Decimal.zero();
    if (ts == this.scale) return this;
    if (ts > this.scale) {
      return new Decimal(this.coeff.mul(pow10BigInt(ts - this.scale)), ts);
    }
    let drop = this.scale - ts;
    let factor = pow10BigInt(drop);
    let isNeg = this.coeff.sign < 0;
    let mag = this.coeff.abs();
    let q = BigInt.zero();
    let r = BigInt.zero();
    try {
      q = mag.div(factor);
      r = mag.rem(factor);
    } catch (_e) {
      return this;
    }
    if (!r.isZero()) {
      let twiceR = r.add(r);
      if (twiceR.compare(factor) >= 0) {
        q = q.add(BigInt.fromI64(1 as i64));
      }
    }
    if (q.isZero()) return Decimal.zero();
    return new Decimal(q.neg() if isNeg else q, ts);
  }

  // Formats as a canonical base-10 string with trailing fractional zeros trimmed.
  toString(): String {
    if (this.isZero()) return String.fromCString("0" as usize);
    let isNeg = this.coeff.sign < 0;
    let digits = this.coeff.abs().toString();
    if (this.scale <= 0) {
      if (!isNeg) return digits;
      let out = new ByteBuffer(digits.len + 1);
      out.writeByte(45);
      out.writeView(digits);
      return out.toView();
    }

    let s = this.scale as isize;
    let out = new ByteBuffer(digits.len + s + 3);
    if (isNeg) out.writeByte(45);
    if (digits.len <= s) {
      out.writeByte(48); // '0'
      out.writeByte(46); // '.'
      let zeros = s - digits.len;
      for (let i: isize = 0; i < zeros; i += 1) {
        out.writeByte(48);
      }
      out.writeView(digits);
    } else {
      let split = digits.len - s;
      out.writeView(digits.slice(0, split));
      out.writeByte(46);
      out.writeView(digits.slice(split, digits.len));
    }

    // Trim trailing fractional zeros and trailing decimal point.
    while (out.len > 0 && bufByteAt(out, out.len - 1) == 48u8) {
      out.len -= 1;
    }
    if (out.len > 0 && bufByteAt(out, out.len - 1) == 46u8) {
      out.len -= 1;
    }
    if (out.len == 0 || (out.len == 1 && bufByteAt(out, 0) == 45u8)) {
      return String.fromCString("0" as usize);
    }
    return out.toView();
  }
}
