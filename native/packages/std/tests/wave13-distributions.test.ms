// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 13C: Zero-alloc probability distributions, special functions,
// non-parametric quantiles, and hypothesis tests.
import { PI, abs, copysign, isNaN } from "@modelscript/std/core/math";
import {
  ChiSquareTestResult,
  TTestResult,
  betaCdf,
  betaFn,
  betaIncI,
  betaPdf,
  binomialCdf,
  binomialPmf,
  chiSquareCdf,
  chiSquareGofTest,
  chiSquarePdf,
  chiSquareQuantile,
  erf,
  erfc,
  expCdf,
  expPdf,
  expQuantile,
  gammaCdf,
  gammaIncLowerP,
  gammaIncUpperQ,
  gammaPdf,
  iqrF64,
  lbeta,
  lgamma,
  medianF64,
  normalCdf,
  normalPdf,
  normalQuantile,
  oneSampleTTest,
  poissonCdf,
  poissonPmf,
  quantileF64,
  studentTCdf,
  studentTPdf,
  studentTQuantile,
  tgamma,
  twoSampleWelchTTest,
} from "@modelscript/std/math/dist";
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";

function approxClose(got: f64, expected: f64, tol: f64): bool {
  if (got == expected) return true;
  if (isNaN(got) || isNaN(expected)) return false;
  let scale = abs(expected);
  if (scale < 1.0) scale = 1.0;
  return abs(got - expected) <= tol * scale;
}

function approxRel(got: f64, expected: f64, tol: f64): bool {
  if (got == expected) return true;
  if (isNaN(got) || isNaN(expected)) return false;
  if (expected == 0.0) return abs(got) <= tol;
  return abs(got - expected) <= tol * abs(expected);
}

export function test_erf_erfc(): i32 {
  let inf = 1.0 / 0.0;
  let nan = 0.0 / 0.0;
  let tol = 1.0e-14;

  // Special values and signed zero
  if (!isNaN(erf(nan))) return 1;
  if (!isNaN(erfc(nan))) return 2;
  if (erf(0.0) != 0.0 || copysign(1.0, erf(-0.0)) >= 0.0) return 3;
  if (erfc(0.0) != 1.0) return 4;
  if (erf(inf) != 1.0 || erf(-inf) != -1.0) return 5;
  if (erfc(inf) != 0.0 || erfc(-inf) != 2.0) return 6;

  // High-precision SciPy / Python math reference points across all 3 Cody regions
  if (!approxRel(erf(0.25), 0.2763263901682369, tol)) return 10;
  if (!approxRel(erfc(0.25), 0.7236736098317631, tol)) return 11;
  if (!approxRel(erf(0.46875), 0.49261347321793797, tol)) return 12;
  if (!approxRel(erfc(0.46875), 0.507386526782062, tol)) return 13;
  if (!approxRel(erf(0.5), 0.5204998778130465, tol)) return 14;
  if (!approxRel(erfc(0.5), 0.4795001221869535, tol)) return 15;
  if (!approxRel(erf(1.0), 0.8427007929497149, tol)) return 16;
  if (!approxRel(erfc(1.0), 0.15729920705028513, tol)) return 17;
  if (!approxRel(erf(2.0), 0.9953222650189527, tol)) return 18;
  if (!approxRel(erfc(2.0), 0.004677734981047265, tol)) return 19;
  if (!approxRel(erf(4.0), 0.9999999845827421, tol)) return 20;
  if (!approxRel(erfc(4.0), 1.541725790028002e-08, tol)) return 21;
  if (!approxRel(erf(5.0), 0.9999999999984626, tol)) return 22;
  if (!approxRel(erfc(5.0), 1.5374597944280351e-12, tol)) return 23;
  if (!approxRel(erfc(10.0), 2.088487583762545e-45, 1.0e-12)) return 24;

  // Odd symmetry erf(-x) = -erf(x) and erfc(-x) = 2 - erfc(x)
  if (!approxRel(erf(-1.5), -0.9661051464753108, tol)) return 30;
  if (!approxRel(erfc(-1.5), 1.9661051464753108, tol)) return 31;
  if (erf(-0.3) != -erf(0.3)) return 32;
  if (erf(-2.7) != -erf(2.7)) return 33;
  if (erf(-6.0) != -erf(6.0)) return 34;
  if (!approxRel(erfc(-5.0), 1.9999999999984626, tol)) return 35;
  if (erfc(28.0) != 0.0 || erfc(-28.0) != 2.0) return 36;

  return 0;
}

export function test_gamma_and_beta_special(): i32 {
  let inf = 1.0 / 0.0;
  let nan = 0.0 / 0.0;
  let tol = 1.0e-13;

  // Special values and poles
  if (!isNaN(lgamma(nan)) || !isNaN(tgamma(nan))) return 1;
  if (lgamma(0.0) != inf || lgamma(-1.0) != inf || lgamma(-2.0) != inf) return 2;
  if (lgamma(inf) != inf || lgamma(-inf) != inf) return 3;
  if (tgamma(inf) != inf || !isNaN(tgamma(-inf)) || !isNaN(tgamma(-1.0))) return 4;
  if (tgamma(0.0) != inf || tgamma(-0.0) != -inf) return 5;
  if (lgamma(1.0) != 0.0 || lgamma(2.0) != 0.0) return 6;
  if (tgamma(1.0) != 1.0 || tgamma(2.0) != 1.0) return 7;

  // Positive and reflection values
  if (!approxRel(lgamma(0.5), 0.5723649429247004, tol)) return 10;
  if (!approxRel(tgamma(0.5), 1.7724538509055159, tol)) return 11;
  if (!approxRel(lgamma(1.5), -0.12078223763524543, tol)) return 12;
  if (!approxRel(tgamma(1.5), 0.886226925452758, tol)) return 13;
  if (!approxRel(lgamma(2.5), 0.2846828704729196, tol)) return 14;
  if (!approxRel(tgamma(2.5), 1.3293403881791372, tol)) return 15;
  if (!approxRel(lgamma(5.0), 3.178053830347945, tol)) return 16;
  if (!approxRel(tgamma(5.0), 24.0, tol)) return 17;
  if (!approxRel(lgamma(10.0), 12.801827480081467, tol)) return 18;
  if (!approxRel(tgamma(10.0), 362880.0, tol)) return 19;
  if (!approxRel(lgamma(50.0), 144.5657439463449, tol)) return 20;
  if (!approxRel(tgamma(50.0), 6.082818640342675e+62, tol)) return 21;
  if (!approxRel(lgamma(-0.5), 1.265512123484645, tol)) return 22;
  if (!approxRel(tgamma(-0.5), -3.544907701811032, tol)) return 23;
  if (!approxRel(lgamma(-1.5), 0.8600470153764812, tol)) return 24;
  if (!approxRel(tgamma(-1.5), 2.3632718012073544, tol)) return 25;
  if (!approxRel(lgamma(-2.5), -0.05624371649767457, tol)) return 26;
  if (!approxRel(tgamma(-2.5), -0.9453087204829417, tol)) return 27;

  // Beta and log-beta
  if (!approxRel(lbeta(2.5, 3.5), -3.3018352699620532, tol)) return 30;
  if (!approxRel(betaFn(2.5, 3.5), 0.03681553890925537, tol)) return 31;
  if (!approxRel(betaFn(0.5, 0.5), PI, tol)) return 32;
  if (!isNaN(lbeta(0.0, 1.0)) || !isNaN(lbeta(1.0, -1.0))) return 33;
  if (!isNaN(betaFn(-1.0, 2.0))) return 34;

  // Incomplete gamma P(a, x) and Q(a, x)
  if (!isNaN(gammaIncLowerP(0.0, 1.0)) || !isNaN(gammaIncUpperQ(1.0, -0.5))) return 40;
  if (gammaIncLowerP(2.0, 0.0) != 0.0 || gammaIncUpperQ(2.0, 0.0) != 1.0) return 41;
  if (gammaIncLowerP(2.0, inf) != 1.0 || gammaIncUpperQ(2.0, inf) != 0.0) return 42;
  if (!approxRel(gammaIncLowerP(0.5, 1.0), 0.8427007929497149, tol)) return 43;
  if (!approxRel(gammaIncUpperQ(0.5, 1.0), 0.15729920705028513, tol)) return 44;
  if (!approxRel(gammaIncLowerP(1.0, 2.5), 0.9179150013761012, tol)) return 45;
  if (!approxRel(gammaIncUpperQ(1.0, 2.5), 0.0820849986238988, tol)) return 46;
  if (!approxRel(gammaIncLowerP(2.5, 3.0), 0.6937810815867212, tol)) return 47;
  if (!approxRel(gammaIncLowerP(10.0, 12.0), 0.7576078383294875, tol)) return 48;
  if (!approxRel(gammaIncLowerP(10.0, 5.0), 0.03182805730620487, tol)) return 49;
  if (!approxRel(gammaIncLowerP(2.0, 3.0), 0.8008517265285442, tol)) return 50;
  if (!approxRel(gammaIncLowerP(3.0, 2.0), 0.3233235838169365, tol)) return 51;
  if (!approxClose(gammaIncLowerP(10.0, 12.0) + gammaIncUpperQ(10.0, 12.0), 1.0, 1.0e-14)) return 52;

  // Regularized incomplete beta I_x(a, b)
  if (!isNaN(betaIncI(-0.1, 1.0, 1.0)) || !isNaN(betaIncI(1.1, 1.0, 1.0))) return 60;
  if (!isNaN(betaIncI(0.5, 0.0, 1.0)) || !isNaN(betaIncI(0.5, 1.0, -1.0))) return 61;
  if (betaIncI(0.0, 2.0, 3.0) != 0.0 || betaIncI(1.0, 2.0, 3.0) != 1.0) return 62;
  if (!approxRel(betaIncI(0.3, 2.0, 5.0), 0.579825, tol)) return 63;
  if (!approxRel(betaIncI(0.8, 0.5, 0.5), 0.7048327646991335, tol)) return 64;
  if (!approxRel(betaIncI(0.25, 10.0, 3.0), 3.7610530853271484e-05, tol)) return 65;
  if (!approxRel(betaIncI(0.4, 2.0, 2.0), 0.352, tol)) return 66;
  if (!approxRel(betaIncI(0.3, 1.0, 4.0), 0.7599, tol)) return 67;
  if (!approxRel(betaIncI(0.7, 3.0, 1.0), 0.343, tol)) return 68;

  return 0;
}

export function test_normal_distribution(): i32 {
  let inf = 1.0 / 0.0;
  let tol = 1.0e-14;

  if (!isNaN(normalPdf(0.0, 0.0, 0.0)) || !isNaN(normalCdf(0.0, 0.0, -1.0))) return 1;
  if (!isNaN(normalQuantile(-0.01, 0.0, 1.0)) || !isNaN(normalQuantile(1.01, 0.0, 1.0))) return 2;
  if (!isNaN(normalQuantile(0.5, 0.0, 0.0))) return 3;
  if (normalQuantile(0.0, 5.0, 2.0) != -inf || normalQuantile(1.0, 5.0, 2.0) != inf) return 4;
  if (normalQuantile(0.5, 5.0, 2.0) != 5.0) return 5;

  if (!approxRel(normalPdf(1.5, 1.0, 2.0), 0.19333405840142462, tol)) return 10;
  if (!approxRel(normalCdf(1.959963984540054, 0.0, 1.0), 0.975, tol)) return 11;
  if (!approxRel(normalQuantile(0.975, 0.0, 1.0), 1.959963984540054, tol)) return 12;

  // Quantile-CDF round-trips including far tails
  let ps = [1.0e-12, 1.0e-9, 1.0e-6, 0.001, 0.01, 0.02425, 0.1, 0.25, 0.5, 0.75, 0.9, 0.97575, 0.99, 0.999, 1.0 - 1.0e-6, 1.0 - 1.0e-9, 1.0 - 1.0e-12];
  let i = 0;
  while (i < 17) {
    let p = ps[i];
    let x = normalQuantile(p, 3.5, 2.25);
    let back = normalCdf(x, 3.5, 2.25);
    if (!approxClose(back, p, 1.0e-14)) return 20 + i;
    i += 1;
  }

  return 0;
}

export function test_student_t_and_chi_square(): i32 {
  let inf = 1.0 / 0.0;
  let tol = 1.0e-11;

  // Student-t validation and exact closed forms
  if (!isNaN(studentTPdf(0.0, 0.0)) || !isNaN(studentTCdf(0.0, -2.0))) return 1;
  if (!isNaN(studentTQuantile(0.5, 0.0)) || !isNaN(studentTQuantile(-0.1, 5.0))) return 2;
  if (studentTQuantile(0.0, 5.0) != -inf || studentTQuantile(1.0, 5.0) != inf) return 3;
  if (studentTCdf(0.0, 7.0) != 0.5 || studentTQuantile(0.5, 7.0) != 0.0) return 4;

  if (!approxRel(studentTPdf(1.5, 5.0), 0.12451734464635514, tol)) return 10;
  if (!approxRel(studentTCdf(1.0, 1.0), 0.75, tol)) return 11;
  if (!approxRel(studentTCdf(2.0, 1.0), 0.8524163823495667, tol)) return 12;
  if (!approxRel(studentTCdf(1.0, 2.0), 0.7886751345948129, tol)) return 13;
  if (!approxRel(studentTCdf(-1.5, 2.0), 0.13619656244550055, tol)) return 14;

  // Student-t quantile round-trips across df = 1, 2, 3, 5, 10, 30, 100
  let dfs = [1.0, 2.0, 3.0, 5.0, 10.0, 30.0, 100.0];
  let ps = [1.0e-6, 0.01, 0.025, 0.1, 0.25, 0.5, 0.75, 0.9, 0.975, 0.99, 1.0 - 1.0e-6];
  let di = 0;
  while (di < 7) {
    let pi = 0;
    while (pi < 11) {
      let p = ps[pi];
      let x = studentTQuantile(p, dfs[di]);
      let back = studentTCdf(x, dfs[di]);
      if (!approxClose(back, p, 1.0e-12)) return 20 + di * 16 + pi;
      pi += 1;
    }
    di += 1;
  }

  // Chi-square validation and values
  if (!isNaN(chiSquarePdf(1.0, 0.0)) || !isNaN(chiSquareCdf(1.0, -1.0))) return 200;
  if (!isNaN(chiSquareQuantile(1.2, 4.0)) || !isNaN(chiSquareQuantile(0.5, 0.0))) return 201;
  if (chiSquarePdf(-1.0, 4.0) != 0.0 || chiSquareCdf(-1.0, 4.0) != 0.0) return 202;
  if (chiSquarePdf(0.0, 1.0) != inf || chiSquarePdf(0.0, 2.0) != 0.5 || chiSquarePdf(0.0, 4.0) != 0.0) return 203;
  if (chiSquareQuantile(0.0, 4.0) != 0.0 || chiSquareQuantile(1.0, 4.0) != inf) return 204;

  // Chi-square quantile round-trips across df = 1, 2, 5, 10, 30
  let cdfs = [1.0, 2.0, 5.0, 10.0, 30.0];
  let cdi = 0;
  while (cdi < 5) {
    let pi = 0;
    while (pi < 11) {
      let p = ps[pi];
      let x = chiSquareQuantile(p, cdfs[cdi]);
      let back = chiSquareCdf(x, cdfs[cdi]);
      if (!approxClose(back, p, 1.0e-12)) return 220 + cdi * 16 + pi;
      pi += 1;
    }
    cdi += 1;
  }

  return 0;
}

export function test_exp_gamma_beta_and_discrete(): i32 {
  let tol = 1.0e-12;

  // Exponential
  if (!isNaN(expPdf(1.0, 0.0)) || !isNaN(expCdf(1.0, -1.0)) || !isNaN(expQuantile(0.5, 0.0))) return 1;
  if (expPdf(-1.0, 2.0) != 0.0 || expCdf(-1.0, 2.0) != 0.0) return 2;
  if (!approxRel(expQuantile(0.9, 2.0), 1.151292546497023, tol)) return 3;
  if (!approxClose(expCdf(expQuantile(0.123456, 3.0), 3.0), 0.123456, 1.0e-13)) return 4;
  if (!approxClose(expCdf(expQuantile(1.0e-8, 2.0), 2.0), 1.0e-8, 1.0e-13)) return 5;

  // Gamma
  if (!isNaN(gammaPdf(1.0, 0.0, 1.0)) || !isNaN(gammaCdf(1.0, 1.0, 0.0))) return 10;
  if (!approxRel(gammaPdf(2.0, 3.0, 1.5), 0.33606271148308164, tol)) return 11;
  if (!approxRel(gammaCdf(2.0, 3.0, 1.5), 0.5768099188731565, tol)) return 12;
  if (gammaPdf(0.0, 1.0, 2.5) != 2.5 || gammaPdf(0.0, 2.0, 2.5) != 0.0) return 13;

  // Beta
  if (!isNaN(betaPdf(0.5, 0.0, 1.0)) || !isNaN(betaCdf(0.5, 1.0, -1.0))) return 20;
  if (betaPdf(-0.1, 2.0, 2.0) != 0.0 || betaPdf(1.1, 2.0, 2.0) != 0.0) return 21;
  if (betaCdf(0.0, 2.0, 2.0) != 0.0 || betaCdf(1.0, 2.0, 2.0) != 1.0) return 22;
  if (!approxRel(betaPdf(0.4, 2.5, 3.5), 1.9161828587118837, tol)) return 23;
  if (!approxRel(betaCdf(0.4, 2.0, 2.0), 0.352, tol)) return 24;

  // Poisson
  if (!isNaN(poissonPmf(0, -1.0)) || !isNaN(poissonCdf(0, -1.0))) return 30;
  if (poissonPmf(-1, 2.5) != 0.0 || poissonCdf(-1, 2.5) != 0.0) return 31;
  if (poissonPmf(0, 0.0) != 1.0 || poissonPmf(1, 0.0) != 0.0 || poissonCdf(0, 0.0) != 1.0) return 32;
  if (!approxRel(poissonPmf(3, 2.5), 0.21376301724973645, tol)) return 33;
  if (!approxRel(poissonCdf(3, 2.5), 0.757576133133066, tol)) return 34;
  let pSum = 0.0;
  let k: i64 = 0;
  while (k <= 40) {
    pSum += poissonPmf(k, 2.5);
    k += 1;
  }
  if (!approxClose(pSum, 1.0, 1.0e-12)) return 35;

  // Binomial
  if (!isNaN(binomialPmf(0, -1, 0.5)) || !isNaN(binomialPmf(0, 5, 1.2))) return 40;
  if (binomialPmf(-1, 10, 0.3) != 0.0 || binomialPmf(11, 10, 0.3) != 0.0) return 41;
  if (binomialCdf(-1, 10, 0.3) != 0.0 || binomialCdf(10, 10, 0.3) != 1.0) return 42;
  if (binomialPmf(0, 5, 0.0) != 1.0 || binomialPmf(5, 5, 1.0) != 1.0) return 43;
  if (!approxRel(binomialPmf(4, 10, 0.3), 0.2001209489999999, tol)) return 44;
  if (!approxRel(binomialCdf(4, 10, 0.3), 0.8497316673999995, tol)) return 45;
  let bSum = 0.0;
  let bk: i64 = 0;
  while (bk <= 10) {
    bSum += binomialPmf(bk, 10, 0.3);
    bk += 1;
  }
  if (!approxClose(bSum, 1.0, 1.0e-12)) return 46;

  return 0;
}

export function test_quantiles_and_hypothesis_tests(): i32 {
  arenaInit(4);
  let tol = 1.0e-11;

  unsafe {
    let qd = alloc(10 * 8) as f64*;
    let scratch = alloc(10 * 8) as f64*;
    qd[0] = 9.0; qd[1] = 1.0; qd[2] = 5.0; qd[3] = 3.0; qd[4] = 7.0;
    qd[5] = 2.0; qd[6] = 8.0; qd[7] = 4.0; qd[8] = 6.0; qd[9] = 10.0;

    if (quantileF64(qd, scratch, 10, 0.0) != 1.0) return 1;
    if (!approxClose(quantileF64(qd, scratch, 10, 0.25), 3.25, 1.0e-14)) return 2;
    if (!approxClose(medianF64(qd, scratch, 10), 5.5, 1.0e-14)) return 3;
    if (!approxClose(quantileF64(qd, scratch, 10, 0.75), 7.75, 1.0e-14)) return 4;
    if (quantileF64(qd, scratch, 10, 1.0) != 10.0) return 5;
    if (!approxClose(iqrF64(qd, scratch, 10), 4.5, 1.0e-14)) return 6;
    // Verify input was NOT mutated
    if (qd[0] != 9.0 || qd[1] != 1.0) return 7;
    // Odd length median
    if (!approxClose(medianF64(qd, scratch, 5), 5.0, 1.0e-14)) return 8;
    // Invalid params
    if (!isNaN(quantileF64(qd, scratch, 0, 0.5)) || !isNaN(quantileF64(qd, scratch, 10, 1.5))) return 9;
  }

  // One-sample t-test
  unsafe {
    let tdata = alloc(8 * 8) as f64*;
    tdata[0] = 2.1; tdata[1] = 2.5; tdata[2] = 2.3; tdata[3] = 2.8;
    tdata[4] = 2.4; tdata[5] = 2.6; tdata[6] = 2.2; tdata[7] = 2.7;
    let r1 = oneSampleTTest(tdata, 8, 2.0);
    if (!approxRel(r1.tStat, 5.196152422706635, tol)) return 10;
    if (r1.df != 7.0) return 11;
    if (!approxRel(r1.pValue, 0.0012583202339363005, tol)) return 12;
    if (!isNaN(oneSampleTTest(tdata, 1, 2.0).tStat)) return 13;
  }

  // Two-sample Welch's t-test
  unsafe {
    let ta = alloc(5 * 8) as f64*;
    let tb = alloc(6 * 8) as f64*;
    ta[0] = 10.0; ta[1] = 12.0; ta[2] = 11.0; ta[3] = 13.0; ta[4] = 14.0;
    tb[0] = 8.0; tb[1] = 7.0; tb[2] = 9.0; tb[3] = 6.0; tb[4] = 10.0; tb[5] = 8.0;
    let r2 = twoSampleWelchTTest(ta, 5, tb, 6);
    if (!approxRel(r2.tStat, 4.3817804600413295, tol)) return 20;
    if (!approxRel(r2.df, 8.196721311475407, tol)) return 21;
    if (!approxRel(r2.pValue, 0.002210474515509633, tol)) return 22;
  }

  // Chi-square goodness-of-fit test
  unsafe {
    let obs = alloc(6 * 8) as f64*;
    let expv = alloc(6 * 8) as f64*;
    obs[0] = 16.0; obs[1] = 18.0; obs[2] = 16.0; obs[3] = 14.0; obs[4] = 12.0; obs[5] = 24.0;
    let e = 100.0 / 6.0;
    expv[0] = e; expv[1] = e; expv[2] = e; expv[3] = e; expv[4] = e; expv[5] = e;
    let r3 = chiSquareGofTest(obs, expv, 6);
    if (!approxRel(r3.chi2Stat, 5.12, tol)) return 30;
    if (r3.df != 5.0) return 31;
    if (!approxRel(r3.pValue, 0.40141159324609554, tol)) return 32;
    expv[0] = 0.0;
    if (!isNaN(chiSquareGofTest(obs, expv, 6).chi2Stat)) return 33;
  }

  return 0;
}

export function test_zero_arena_alloc_all_functions(): i32 {
  arenaInit(4);
  unsafe {
    let data = alloc(8 * 8) as f64*;
    let data2 = alloc(6 * 8) as f64*;
    let scratch = alloc(8 * 8) as f64*;
    let obs = alloc(6 * 8) as f64*;
    let expv = alloc(6 * 8) as f64*;

    data[0] = 2.1; data[1] = 2.5; data[2] = 2.3; data[3] = 2.8;
    data[4] = 2.4; data[5] = 2.6; data[6] = 2.2; data[7] = 2.7;
    data2[0] = 8.0; data2[1] = 7.0; data2[2] = 9.0; data2[3] = 6.0; data2[4] = 10.0; data2[5] = 8.0;
    obs[0] = 16.0; obs[1] = 18.0; obs[2] = 16.0; obs[3] = 14.0; obs[4] = 12.0; obs[5] = 24.0;
    let e = 100.0 / 6.0;
    expv[0] = e; expv[1] = e; expv[2] = e; expv[3] = e; expv[4] = e; expv[5] = e;

    let before = arenaAllocatedBytes();
    let acc = 0.0;
    acc += erf(0.7) + erfc(1.3) + lgamma(3.5) + tgamma(4.5) + lbeta(2.0, 3.0) + betaFn(2.0, 3.0);
    acc += gammaIncLowerP(2.5, 3.0) + gammaIncUpperQ(2.5, 3.0) + betaIncI(0.3, 2.0, 5.0);
    acc += normalPdf(0.5, 0.0, 1.0) + normalCdf(0.5, 0.0, 1.0) + normalQuantile(0.7, 0.0, 1.0);
    acc += studentTPdf(1.2, 5.0) + studentTCdf(1.2, 5.0) + studentTQuantile(0.9, 5.0);
    acc += chiSquarePdf(3.0, 4.0) + chiSquareCdf(3.0, 4.0) + chiSquareQuantile(0.95, 4.0);
    acc += expPdf(1.0, 2.0) + expCdf(1.0, 2.0) + expQuantile(0.5, 2.0);
    acc += gammaPdf(2.0, 3.0, 1.5) + gammaCdf(2.0, 3.0, 1.5);
    acc += betaPdf(0.4, 2.5, 3.5) + betaCdf(0.4, 2.5, 3.5);
    acc += poissonPmf(3, 2.5) + poissonCdf(3, 2.5);
    acc += binomialPmf(4, 10, 0.3) + binomialCdf(4, 10, 0.3);
    acc += quantileF64(data, scratch, 8, 0.25) + medianF64(data, scratch, 8) + iqrF64(data, scratch, 8);
    let r1 = oneSampleTTest(data, 8, 2.0);
    let r2 = twoSampleWelchTTest(data, 8, data2, 6);
    let r3 = chiSquareGofTest(obs, expv, 6);
    acc += r1.pValue + r2.pValue + r3.pValue;
    let after = arenaAllocatedBytes();

    if (isNaN(acc) || acc <= 0.0) return 1;
    if (after != before) return 99;
  }
  return 0;
}
