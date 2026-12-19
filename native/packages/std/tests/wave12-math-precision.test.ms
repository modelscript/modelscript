// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 12C: < 2 ULP precision for log/log2/log10/atan/atan2 + expm1/log1p in core/math.ms.
import {
  E,
  PI,
  abs,
  atan,
  atan2,
  copysign,
  expm1,
  isNaN,
  log,
  log10,
  log1p,
  log2,
  powInteger,
} from "@modelscript/std/core/math";

const EPS: f64 = 2.220446049250313e-16;
const MAX_REL: f64 = 5.0e-16; // < 2.25 ULP worst-case relative bound

// Compute minimum positive IEEE-754 subnormal 2^-1074 without relying on subnormal literal parsing.
function minSubnormal(): f64 {
  return 2.2250738585072014e-308 * powInteger(2.0, -52);
}

function isNegZero(x: f64): bool {
  return x == 0.0 && copysign(1.0, x) < 0.0;
}

function isPosZero(x: f64): bool {
  return x == 0.0 && copysign(1.0, x) > 0.0;
}

function approxRel(got: f64, expected: f64): bool {
  if (got == expected) return true;
  if (expected == 0.0) return abs(got) <= EPS;
  return abs(got - expected) <= MAX_REL * abs(expected);
}

// Strict 2-ULP bound using binary-exponent upper bound: ULP(x) in [0.5*eps*|x|, eps*|x|].
function within2Ulp(got: f64, expected: f64): bool {
  if (got == expected) return true;
  if (expected == 0.0) return abs(got) == 0.0;
  return abs(got - expected) <= 2.0 * EPS * abs(expected);
}

export function test_log_precision_and_edges(): i32 {
  let inf = 1.0 / 0.0;
  let negZero = -0.0;

  if (!isNaN(log(0.0 / 0.0))) return 1;
  if (!isNaN(log(-1.0))) return 2;
  if (log(0.0) != -inf) return 3;
  if (log(negZero) != -inf) return 4;
  if (log(inf) != inf) return 5;
  if (!isPosZero(log(1.0))) return 6;

  // Normal, boundary, near-1, tiny/subnormal, and huge values
  let sub = minSubnormal();
  if (!within2Ulp(log(sub), -744.4400719213812)) return 10;
  if (!within2Ulp(log(1e-308), -709.1962086421661)) return 11;
  if (!within2Ulp(log(2.2250738585072014e-308), -708.3964185322641)) return 12;
  if (!within2Ulp(log(1e-100), -230.25850929940458)) return 13;
  if (!within2Ulp(log(1e-12), -27.631021115928547)) return 14;
  if (!within2Ulp(log(0.25), -1.3862943611198906)) return 15;
  if (!within2Ulp(log(0.5), -0.6931471805599453)) return 16;
  if (!within2Ulp(log(0.7071067811865475), -0.34657359027997275)) return 17;
  if (!within2Ulp(log(0.7071067811865476), -0.3465735902799726)) return 18;
  if (!within2Ulp(log(1.0 - powInteger(2.0, -53)), -1.1102230246251565e-16)) return 19;
  if (!within2Ulp(log(1.0 + powInteger(2.0, -52)), 2.2204460492503128e-16)) return 20;
  if (!within2Ulp(log(1.000000000001), 1.000088900581841e-12)) return 21;
  if (!within2Ulp(log(1.414213562373095), 0.3465735902799726)) return 22;
  if (!within2Ulp(log(1.4142135623730951), 0.3465735902799727)) return 23;
  if (!within2Ulp(log(2.0), 0.6931471805599453)) return 24;
  if (!within2Ulp(log(E), 1.0)) return 25;
  if (!within2Ulp(log(10.0), 2.302585092994046)) return 26;
  if (!within2Ulp(log(100.0), 4.605170185988092)) return 27;
  if (!within2Ulp(log(10000000000.0), 23.025850929940457)) return 28;
  if (!within2Ulp(log(1e100), 230.25850929940458)) return 29;
  if (!within2Ulp(log(1e308), 709.1962086421661)) return 30;
  if (!within2Ulp(log(1.7976931348623157e308), 709.782712893384)) return 31;

  // Stricter < 5e-16 check on non-border points
  if (!approxRel(log(1.000000000001), 1.000088900581841e-12)) return 32;
  if (!approxRel(log(sub), -744.4400719213812)) return 33;
  if (!approxRel(log(1.7976931348623157e308), 709.782712893384)) return 34;

  return 0;
}

export function test_log2_exact_and_precision(): i32 {
  let inf = 1.0 / 0.0;

  if (!isNaN(log2(0.0 / 0.0))) return 1;
  if (!isNaN(log2(-2.0))) return 2;
  if (log2(0.0) != -inf) return 3;
  if (log2(-0.0) != -inf) return 4;
  if (log2(inf) != inf) return 5;
  if (!isPosZero(log2(1.0))) return 6;

  // Exact 0 ULP for powers of 2 from subnormal 2^-1074 up to 2^1023
  if (log2(minSubnormal()) != -1074.0) return 10;
  if (log2(2.2250738585072014e-308) != -1022.0) return 11;
  let p = 1.0;
  for (let k = 0; k <= 1023; k += 1) {
    if (log2(p) != (k as f64)) return 100 + k;
    p *= 2.0;
  }
  let q = 0.5;
  for (let k = -1; k >= -1074; k -= 1) {
    if (log2(q) != (k as f64)) return 2000 - k;
    q *= 0.5;
  }

  // Non-powers of 2
  if (!within2Ulp(log2(1e-308), -1023.1538532253076)) return 30;
  if (!within2Ulp(log2(0.7071067811865475), -0.5000000000000001)) return 31;
  if (!within2Ulp(log2(0.7071067811865476), -0.4999999999999999)) return 32;
  if (!within2Ulp(log2(1.000000000001), 1.4428232973175175e-12)) return 33;
  if (!within2Ulp(log2(1.414213562373095), 0.4999999999999999)) return 34;
  if (!within2Ulp(log2(1.4142135623730951), 0.5000000000000001)) return 35;
  if (!within2Ulp(log2(3.0), 1.584962500721156)) return 36;
  if (!within2Ulp(log2(10.0), 3.321928094887362)) return 37;
  if (!within2Ulp(log2(1e100), 332.19280948873626)) return 38;
  if (!within2Ulp(log2(1e308), 1023.1538532253076)) return 39;
  if (!within2Ulp(log2(1.7976931348623157e308), 1024.0)) return 40;

  return 0;
}

export function test_log10_precision_and_edges(): i32 {
  let inf = 1.0 / 0.0;

  if (!isNaN(log10(0.0 / 0.0))) return 1;
  if (!isNaN(log10(-10.0))) return 2;
  if (log10(0.0) != -inf) return 3;
  if (log10(-0.0) != -inf) return 4;
  if (log10(inf) != inf) return 5;
  if (!isPosZero(log10(1.0))) return 6;

  // Exact integers for 10^0 .. 10^15
  let p = 1.0;
  for (let n = 0; n <= 15; n += 1) {
    if (log10(p) != (n as f64)) return 100 + n;
    p *= 10.0;
  }

  // Normal, tiny/subnormal, near-1, huge
  if (!within2Ulp(log10(minSubnormal()), -323.3062153431158)) return 20;
  if (!within2Ulp(log10(1e-308), -308.0)) return 21;
  if (!within2Ulp(log10(1e-10), -10.0)) return 22;
  if (!within2Ulp(log10(0.5), -0.3010299956639812)) return 23;
  if (!within2Ulp(log10(0.7071067811865476), -0.15051499783199057)) return 24;
  if (!within2Ulp(log10(1.000000000001), 4.343330909353833e-13)) return 25;
  if (!within2Ulp(log10(1.4142135623730951), 0.15051499783199063)) return 26;
  if (!within2Ulp(log10(2.0), 0.3010299956639812)) return 27;
  if (!within2Ulp(log10(1e100), 100.0)) return 28;
  if (!within2Ulp(log10(1e308), 308.0)) return 29;
  if (!within2Ulp(log10(1.7976931348623157e308), 308.25471555991675)) return 30;

  // Verify powInteger(10.0, -3)
  if (!approxRel(log10(powInteger(10.0, -3)), -3.0)) return 31;

  return 0;
}

export function test_expm1_and_log1p(): i32 {
  let inf = 1.0 / 0.0;
  let negZero = -0.0;

  // expm1 edge cases & signed zero preservation
  if (!isNaN(expm1(0.0 / 0.0))) return 1;
  if (!isPosZero(expm1(0.0))) return 2;
  if (!isNegZero(expm1(negZero))) return 3;
  if (expm1(inf) != inf) return 4;
  if (expm1(-inf) != -1.0) return 5;
  if (expm1(710.0) != inf) return 6;
  if (expm1(-37.5) != -1.0) return 7;
  if (expm1(-100.0) != -1.0) return 8;

  // expm1 near-zero cancellation and normal/extreme values
  if (!approxRel(expm1(1e-15), 1.0000000000000007e-15)) return 10;
  if (!approxRel(expm1(-1e-15), -9.999999999999995e-16)) return 11;
  if (!within2Ulp(expm1(1e-12), 1.0000000000005e-12)) return 12;
  if (!within2Ulp(expm1(-1e-12), -9.999999999995e-13)) return 13;
  if (!within2Ulp(expm1(1e-8), 1.0000000050000001e-8)) return 14;
  if (!within2Ulp(expm1(-1e-8), -9.999999950000001e-9)) return 15;
  if (!within2Ulp(expm1(0.1), 0.10517091807564763)) return 16;
  if (!within2Ulp(expm1(-0.1), -0.09516258196404043)) return 17;
  if (!within2Ulp(expm1(0.34), 0.40494759056359386)) return 18;
  if (!within2Ulp(expm1(-0.34), -0.2882296772373903)) return 19;
  if (!within2Ulp(expm1(0.35), 0.41906754859325723)) return 20;
  if (!within2Ulp(expm1(-0.35), -0.29531191028128656)) return 21;
  if (!within2Ulp(expm1(0.39554337473838275), 0.48519098696875995)) return 22;
  if (!within2Ulp(expm1(0.5), 0.6487212707001282)) return 23;
  if (!within2Ulp(expm1(-0.5), -0.3934693402873666)) return 24;
  if (!within2Ulp(expm1(1.0), 1.718281828459045)) return 25;
  if (!within2Ulp(expm1(-1.0), -0.6321205588285577)) return 26;
  if (!within2Ulp(expm1(10.0), 22025.465794806718)) return 27;
  if (!within2Ulp(expm1(-10.0), -0.9999546000702375)) return 28;
  if (!within2Ulp(expm1(-37.4), -0.9999999999999999)) return 29;
  if (!within2Ulp(expm1(709.0), 8.218407461554972e307)) return 30;
  if (!within2Ulp(expm1(709.7827128933839), 1.7976931348620688e308)) return 31;

  // log1p edge cases & signed zero preservation
  if (!isNaN(log1p(0.0 / 0.0))) return 40;
  if (!isNaN(log1p(-1.5))) return 41;
  if (log1p(-1.0) != -inf) return 42;
  if (!isPosZero(log1p(0.0))) return 43;
  if (!isNegZero(log1p(negZero))) return 44;
  if (log1p(inf) != inf) return 45;

  // log1p near-zero cancellation and normal/huge values
  if (!approxRel(log1p(1e-15), 9.999999999999995e-16)) return 50;
  if (!approxRel(log1p(-1e-15), -1.0000000000000007e-15)) return 51;
  if (!within2Ulp(log1p(1e-12), 9.999999999995e-13)) return 52;
  if (!within2Ulp(log1p(-1e-12), -1.0000000000005e-12)) return 53;
  if (!within2Ulp(log1p(1e-8), 9.999999950000001e-9)) return 54;
  if (!within2Ulp(log1p(-1e-8), -1.0000000050000001e-8)) return 55;
  if (!within2Ulp(log1p(0.1), 0.09531017980432487)) return 56;
  if (!within2Ulp(log1p(-0.1), -0.10536051565782631)) return 57;
  if (!within2Ulp(log1p(0.34), 0.29266961396282)) return 58;
  if (!within2Ulp(log1p(-0.34), -0.41551544396166584)) return 59;
  if (!approxRel(log1p(0.35), 0.30010459245033805)) return 60;
  if (!within2Ulp(log1p(-0.35), -0.4307829160924542)) return 61;
  if (!within2Ulp(log1p(0.5), 0.4054651081081644)) return 62;
  if (!within2Ulp(log1p(-0.5), -0.6931471805599453)) return 63;
  if (!within2Ulp(log1p(1.0), 0.6931471805599453)) return 64;
  if (!within2Ulp(log1p(-0.999999), -13.815510557935518)) return 65;
  if (!within2Ulp(log1p(10.0), 2.3978952727983707)) return 66;
  if (!within2Ulp(log1p(1e10), 23.025850930040455)) return 67;
  if (!within2Ulp(log1p(1e300), 690.7755278982137)) return 68;

  // Inverse round-trip near zero
  let x = 1.23456789e-11;
  if (abs(log1p(expm1(x)) - x) > 2.0 * EPS * x) return 70;
  if (abs(expm1(log1p(-x)) + x) > 2.0 * EPS * x) return 71;

  return 0;
}

export function test_atan_and_atan2_precision(): i32 {
  let inf = 1.0 / 0.0;
  let negZero = -0.0;

  // atan edge cases & signed zero
  if (!isNaN(atan(0.0 / 0.0))) return 1;
  if (!isPosZero(atan(0.0))) return 2;
  if (!isNegZero(atan(negZero))) return 3;
  if (atan(inf) != 1.5707963267948966) return 4;
  if (atan(-inf) != -1.5707963267948966) return 5;

  // atan precision across shift/inversion boundaries
  if (!within2Ulp(atan(1e-16), 1e-16)) return 10;
  if (!within2Ulp(atan(1e-8), 1e-8)) return 11;
  if (!within2Ulp(atan(0.1), 0.09966865249116204)) return 12;
  if (!within2Ulp(atan(0.2679491924311227), 0.2617993877991494)) return 13;
  if (!within2Ulp(atan(0.3), 0.2914567944778671)) return 14;
  if (!within2Ulp(atan(0.5), 0.4636476090008061)) return 15;
  if (!within2Ulp(atan(0.5773502691896257), 0.5235987755982988)) return 16;
  if (!within2Ulp(atan(-0.5773502691896257), -0.5235987755982988)) return 17;
  if (!within2Ulp(atan(0.9999999999999999), 0.7853981633974483)) return 18;
  if (!within2Ulp(atan(1.0), 0.7853981633974483)) return 19;
  if (!within2Ulp(atan(1.0000000000000002), 0.7853981633974484)) return 20;
  if (!within2Ulp(atan(1.5), 0.982793723247329)) return 21;
  if (!within2Ulp(atan(1.7320508075688772), 1.0471975511965976)) return 22;
  if (!within2Ulp(atan(-1.7320508075688772), -1.0471975511965976)) return 23;
  if (!within2Ulp(atan(10.0), 1.4711276743037347)) return 24;
  if (!within2Ulp(atan(1e8), 1.5707963167948966)) return 25;
  if (!within2Ulp(atan(1e16), 1.5707963267948966)) return 26;
  if (!within2Ulp(atan(1e300), 1.5707963267948966)) return 27;
  if (!within2Ulp(atan(-1e300), -1.5707963267948966)) return 28;

  // atan2 IEEE-754 signed zero, infinity, and NaN cases
  if (!isNaN(atan2(0.0 / 0.0, 1.0))) return 40;
  if (!isNaN(atan2(1.0, 0.0 / 0.0))) return 41;
  if (!isPosZero(atan2(0.0, 0.0))) return 42;
  if (!isNegZero(atan2(negZero, 0.0))) return 43;
  if (atan2(0.0, negZero) != PI) return 44;
  if (atan2(negZero, negZero) != -PI) return 45;
  if (atan2(inf, inf) != 0.7853981633974483) return 46;
  if (atan2(inf, -inf) != 2.356194490192345) return 47;
  if (atan2(-inf, inf) != -0.7853981633974483) return 48;
  if (atan2(-inf, -inf) != -2.356194490192345) return 49;
  if (!isNegZero(atan2(negZero, inf))) return 50;
  if (atan2(-1.0, -inf) != -PI) return 51;

  // atan2 quadrants & extreme exponent ratios
  if (!within2Ulp(atan2(1.0, 1.0), 0.7853981633974483)) return 60;
  if (!within2Ulp(atan2(1.0, -1.0), 2.356194490192345)) return 61;
  if (!within2Ulp(atan2(-1.0, 1.0), -0.7853981633974483)) return 62;
  if (!within2Ulp(atan2(-1.0, -1.0), -2.356194490192345)) return 63;
  if (!within2Ulp(atan2(1e-20, -1.0), 3.141592653589793)) return 64;
  if (!within2Ulp(atan2(-1e-20, -1.0), -3.141592653589793)) return 65;
  if (!within2Ulp(atan2(1.0, -1e-20), 1.5707963267948966)) return 66;
  if (!within2Ulp(atan2(-1.0, -1e-20), -1.5707963267948966)) return 67;
  if (!within2Ulp(atan2(1e300, 1e300), 0.7853981633974483)) return 68;
  if (!within2Ulp(atan2(1e-305, 1e-305), 0.7853981633974483)) return 69;
  if (atan2(1e300, 1e-300) != 1.5707963267948966) return 70;
  if (atan2(1e300, -1e-300) != 1.5707963267948966) return 71;
  if (atan2(-1e300, 1e-300) != -1.5707963267948966) return 72;
  if (atan2(-1e300, -1e-300) != -1.5707963267948966) return 73;
  if (!isPosZero(atan2(1e-305, 1e300))) return 74;
  if (atan2(1e-305, -1e300) != PI) return 75;
  let sub = minSubnormal();
  if (!within2Ulp(atan2(sub, sub), 0.7853981633974483)) return 76;
  if (!within2Ulp(atan2(sub, -sub), 2.356194490192345)) return 77;
  if (!within2Ulp(atan2(-sub, -sub), -2.356194490192345)) return 78;
  if (!within2Ulp(atan2(3.0, 4.0), 0.6435011087932844)) return 79;
  if (!within2Ulp(atan2(-3.0, 4.0), -0.6435011087932844)) return 80;
  if (!within2Ulp(atan2(3.0, -4.0), 2.498091544796509)) return 81;
  if (!within2Ulp(atan2(-3.0, -4.0), -2.498091544796509)) return 82;

  return 0;
}
