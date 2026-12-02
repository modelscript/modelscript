// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  CongruenceDomain,
  CongruenceEnv,
  CongruenceValue,
} from "../src/formal/abstract_interpretation/congruence_domain.js";
import {
  FloatErrorDomain,
  FloatErrorEnv,
  FloatErrorValue,
  type FloatPrecision,
} from "../src/formal/abstract_interpretation/float_error_domain.js";
import {
  NumericalInterval as Interval,
  IntervalEnvironment,
} from "../src/formal/abstract_interpretation/interval_domain.js";
import { ReducedProductDomain, ReducedProductState } from "../src/formal/abstract_interpretation/reduced_product.js";

describe("FloatErrorDomain (Fluctuat-style affine real + rounding error)", () => {
  it("tracks error accumulation across float32, float64, and Q15 fixed-point precisions", () => {
    const f64Domain = new FloatErrorDomain("float64");
    const f32Domain = new FloatErrorDomain("float32");
    const q15: FloatPrecision = { kind: "fixed", intBits: 0, fracBits: 15 };
    const q15Domain = new FloatErrorDomain(q15);

    // Repeated sum of 0.1 (10 times) in float32 vs float64
    let env64 = f64Domain.assignConst(f64Domain.top(), "acc", 0, "float64");
    let env32 = f32Domain.assignConst(f32Domain.top(), "acc", 0, "float32");
    let actual32 = Math.fround(0);
    for (let i = 0; i < 10; i++) {
      env64 = f64Domain.assignAdd(env64, "acc", "acc", 0.1);
      env32 = f32Domain.assignAdd(env32, "acc", "acc", 0.1);
      actual32 = Math.fround(actual32 + Math.fround(0.1));
    }

    const v64 = env64.get("acc");
    const v32 = env32.get("acc");
    assert.ok(v32.maxAbsError > v64.maxAbsError, "float32 error must exceed float64 error");
    assert.ok(Math.abs(actual32 - 1.0) <= v32.maxAbsError, "sound error bound encloses actual float32 error");
    assert.ok(v32.floatLo <= actual32 && actual32 <= v32.floatHi);
    assert.strictEqual(v32.canBeNaN, false);
    assert.strictEqual(v32.canBeInf, false);

    // Q15 fixed-point: exact addition without overflow, 2^-16 rounding error on multiplication
    let envQ15 = q15Domain.assignConst(q15Domain.top(), "a", 0.25, q15);
    envQ15 = q15Domain.assignConst(envQ15, "b", 0.5, q15);
    envQ15 = q15Domain.assignAdd(envQ15, "sum", "a", "b"); // 0.75 (exact in Q15)
    assert.strictEqual(envQ15.get("sum").maxAbsError, 0);
    assert.strictEqual(envQ15.get("sum").canBeInf, false);

    envQ15 = q15Domain.assignMul(envQ15, "prod", "a", "b"); // 0.125 with Q15 mult rounding bound <= 2^-16
    assert.strictEqual(envQ15.get("prod").maxAbsError, 2 ** -16);
    assert.strictEqual(envQ15.get("prod").canBeInf, false);

    // Q15 overflow detection: 0.75 + 0.5 = 1.25 > 1 - 2^-15
    envQ15 = q15Domain.assignAdd(envQ15, "ovf", "sum", "b");
    assert.strictEqual(envQ15.get("ovf").canBeInf, true);
  });

  it("detects NaN, Inf, and subnormal IEEE-754 flags accurately", () => {
    // sqrt([-1, 4]) -> [0, 2] with canBeNaN = true
    const partialNeg = FloatErrorValue.interval(-1, 4, "float64");
    const sqrtPartial = partialNeg.sqrt();
    assert.strictEqual(sqrtPartial.isBottom(), false);
    assert.strictEqual(sqrtPartial.canBeNaN, true);
    assert.strictEqual(sqrtPartial.canBeInf, false);
    assert.ok(sqrtPartial.realLo === 0 && sqrtPartial.realHi >= 2);

    // sqrt([-4, -1]) -> definite NaN (empty finite real part, non-bottom)
    const definiteNeg = FloatErrorValue.interval(-4, -1, "float64").sqrt();
    assert.strictEqual(definiteNeg.isBottom(), false);
    assert.strictEqual(definiteNeg.canBeNaN, true);
    assert.strictEqual(definiteNeg.hasFiniteRealRange(), false);

    // 0 / 0 -> canBeNaN & canBeInf
    const zeroDiv = FloatErrorValue.interval(-1, 1, "float64").div(FloatErrorValue.interval(-1, 1, "float64"));
    assert.strictEqual(zeroDiv.canBeNaN, true);
    assert.strictEqual(zeroDiv.canBeInf, true);

    // Inf - Inf -> canBeNaN
    const infA = FloatErrorValue.const(Infinity, "float64");
    const infB = FloatErrorValue.const(Infinity, "float64");
    assert.strictEqual(infA.sub(infB).canBeNaN, true);

    // Float32 overflow -> canBeInf
    const huge = FloatErrorValue.const(1e38, "float32");
    const ovf = huge.mul(FloatErrorValue.const(10, "float32"));
    assert.strictEqual(ovf.canBeInf, true);

    // Subnormal detection in float32 and float64
    const sub32 = FloatErrorValue.const(1e-40, "float32");
    assert.strictEqual(sub32.canBeSubnormal, true);
    const norm32 = FloatErrorValue.const(1.0, "float32");
    assert.strictEqual(norm32.canBeSubnormal, false);
    const sub64 = FloatErrorValue.const(1e-315, "float64");
    assert.strictEqual(sub64.canBeSubnormal, true);
  });

  it("detects catastrophic cancellation and preserves correlated affine cancellation", () => {
    // Catastrophic cancellation in float32: (1e8 + 1) - 1e8
    const big = FloatErrorValue.const(1e8, "float32");
    const one = FloatErrorValue.const(1, "float32");
    const added = big.add(one);
    const diff = added.sub(big);
    assert.ok(diff.realLo <= 1 && diff.realHi >= 1);
    assert.ok(diff.maxAbsError > 1, `Expected large rounding error, got ${diff.maxAbsError}`);
    assert.ok(diff.maxRelError > 1, `Expected relative error > 1, got ${diff.maxRelError}`);
    assert.strictEqual(diff.hasPotentialCancellation(), true);

    // Correlated affine cancellation: y = x + 1, z = y - x => [1, 1] and x - x => [0, 0] with 0 error
    const x = FloatErrorValue.interval(1000, 1001, "float64");
    const y = x.add(FloatErrorValue.const(1, "float64"));
    const yMinusX = y.sub(x);
    assert.strictEqual(yMinusX.realLo, 1);
    assert.strictEqual(yMinusX.realHi, 1);

    const xMinusX = x.sub(x);
    assert.strictEqual(xMinusX.realLo, 0);
    assert.strictEqual(xMinusX.realHi, 0);
    assert.strictEqual(xMinusX.maxAbsError, 0);
  });

  it("supports abs, castTo, and AbstractDomain lattice laws", () => {
    const d = new FloatErrorDomain("float64");
    const top = d.top();
    const bot = d.bottom();
    assert.strictEqual(d.isTop(top), true);
    assert.strictEqual(d.isBottom(bot), true);
    assert.strictEqual(d.isLeq(bot, top), true);
    assert.strictEqual(d.isLeq(top, bot), false);

    const vStraddle = FloatErrorValue.interval(-3, 2, "float64", 0.01);
    const vAbs = vStraddle.abs();
    assert.strictEqual(vAbs.realLo, 0);
    assert.strictEqual(vAbs.realHi, 3);
    assert.strictEqual(vAbs.maxAbsError, 0.01);

    // castTo float32 adds rounding error
    const v64 = FloatErrorValue.interval(1, 2, "float64", 0);
    const v32 = v64.castTo("float32");
    assert.strictEqual(v32.precision, "float32");
    assert.ok(v32.maxAbsError > 0);
    // Widening cast back to float64 preserves existing error without adding more
    const back64 = v32.castTo("float64");
    assert.strictEqual(back64.precision, "float64");
    assert.strictEqual(back64.maxAbsError, v32.maxAbsError);

    const e1 = d.assignInterval(top, "x", 1, 3, "float64", 1e-6);
    const e2 = d.assignInterval(top, "x", 2, 5, "float64", 2e-6);
    const j = d.join(e1, e2);
    assert.strictEqual(d.isLeq(e1, j), true);
    assert.strictEqual(d.isLeq(e2, j), true);
    assert.strictEqual(j.get("x").realLo, 1);
    assert.strictEqual(j.get("x").realHi, 5);
    assert.strictEqual(j.get("x").maxAbsError, 2e-6);

    const m = d.meet(e1, e2);
    assert.strictEqual(m.get("x").realLo, 2);
    assert.strictEqual(m.get("x").realHi, 3);
    assert.strictEqual(m.get("x").maxAbsError, 1e-6);

    const eDisjoint = d.assignInterval(top, "x", 10, 12, "float64");
    assert.strictEqual(d.isBottom(d.meet(e1, eDisjoint)), true);

    const w = d.widen(e1, e2, [0, 4, 10]);
    assert.strictEqual(w.get("x").realLo, 1);
    assert.strictEqual(w.get("x").realHi, 10);
    assert.strictEqual(w.get("x").maxAbsError, Infinity);

    const n = d.narrow(w, e2);
    assert.strictEqual(n.get("x").realHi, 10);
    assert.strictEqual(n.get("x").maxAbsError, 2e-6);

    const cloned = d.clone(e1);
    assert.strictEqual(d.equals(e1, cloned), true);
  });
});

describe("CongruenceDomain (linear congruence lattice aℤ + b)", () => {
  it("computes canonical representations, gcd join, CRT meet, and contradictions", () => {
    const top = CongruenceValue.top();
    const bot = CongruenceValue.bottom();
    assert.strictEqual(top.stride, 1n);
    assert.strictEqual(top.offset, 0n);
    assert.strictEqual(top.isTop(), true);
    assert.strictEqual(bot.isBottom(), true);

    // Constant normalization and negative offset normalization
    const c6 = CongruenceValue.const(6);
    const c10 = CongruenceValue.const(10);
    assert.strictEqual(c6.isConstant(), true);
    assert.strictEqual(CongruenceValue.from(4, -1).offset, 3n);

    // Join via gcd(a1, a2, |b1 - b2|)
    assert.strictEqual(c6.join(c10).equals(CongruenceValue.from(4, 2)), true);
    const j1 = CongruenceValue.from(4, 1).join(CongruenceValue.from(4, 3));
    assert.strictEqual(j1.equals(CongruenceValue.from(2, 1)), true);

    // Meet via CRT: x ≡ 2 (mod 3) and x ≡ 3 (mod 5) => x ≡ 8 (mod 15)
    const mCrt = CongruenceValue.from(3, 2).meet(CongruenceValue.from(5, 3));
    assert.strictEqual(mCrt.equals(CongruenceValue.from(15, 8)), true);
    assert.strictEqual(mCrt.contains(8), true);
    assert.strictEqual(mCrt.contains(23), true);
    assert.strictEqual(mCrt.contains(2), false);

    // Contradictory meet: x ≡ 1 (mod 6) and x ≡ 2 (mod 4) => ⊥
    const mContra = CongruenceValue.from(6, 1).meet(CongruenceValue.from(4, 2));
    assert.strictEqual(mContra.isBottom(), true);

    // Lattice ordering
    assert.strictEqual(mCrt.isLeq(CongruenceValue.from(3, 2)), true);
    assert.strictEqual(mCrt.isLeq(CongruenceValue.from(5, 3)), true);
    assert.strictEqual(CongruenceValue.from(4, 2).isLeq(CongruenceValue.from(2, 0)), true);
    assert.strictEqual(CongruenceValue.from(2, 0).isLeq(CongruenceValue.from(4, 2)), false);
  });

  it("supports arithmetic (add, sub, mul, rem) and CongruenceDomain environment ops", () => {
    const d = new CongruenceDomain();
    let env = d.top();
    env = d.assignCongruence(env, "even", 2, 0);
    env = d.assignCongruence(env, "odd", 2, 1);
    env = d.assignAdd(env, "sumEO", "even", "odd");
    env = d.assignSub(env, "diffOO", "odd", "odd");
    env = d.assignMul(env, "prodEE", "even", "even");
    env = d.assignMul(env, "prodOO", "odd", "odd");
    env = d.assignRem(env, "remOE", "odd", "even");

    assert.strictEqual(env.get("sumEO").equals(CongruenceValue.from(2, 1)), true);
    assert.strictEqual(env.get("diffOO").equals(CongruenceValue.from(2, 0)), true);
    assert.strictEqual(env.get("prodEE").equals(CongruenceValue.from(4, 0)), true);
    assert.strictEqual(env.get("prodOO").equals(CongruenceValue.from(2, 1)), true);
    assert.strictEqual(env.get("remOE").equals(CongruenceValue.from(2, 1)), true);

    // (4ℤ + 2) % 2 === 0
    const modZero = CongruenceValue.from(4, 2).rem(CongruenceValue.const(2));
    assert.strictEqual(modZero.equals(CongruenceValue.const(0)), true);

    // Division/remainder by 0 yields BOTTOM
    assert.strictEqual(CongruenceValue.from(2, 1).rem(CongruenceValue.const(0)).isBottom(), true);

    // Domain join/meet/widen/narrow/equals
    const b1 = d.assignCongruence(d.top(), "k", 4, 0);
    const b2 = d.assignCongruence(d.top(), "k", 4, 2);
    const joined = d.join(b1, b2);
    assert.strictEqual(joined.get("k").equals(CongruenceValue.from(2, 0)), true);
    assert.strictEqual(d.isLeq(b1, joined), true);
    assert.strictEqual(d.isLeq(b2, joined), true);
    assert.strictEqual(d.equals(d.widen(b1, b2), joined), true);
    assert.strictEqual(d.equals(d.narrow(joined, b1), b1), true);
    assert.strictEqual(d.isBottom(d.meet(b1, b2)), true);
  });
});

describe("ReducedProductState & ReducedProductDomain (FloatError + Congruence integration)", () => {
  it("preserves backwards compatibility with legacy constructor signatures", () => {
    const base = ReducedProductState.top(8);
    const legacy = new ReducedProductState(
      base.intervals.set("x", new Interval(1, 5)),
      base.octagon,
      base.varIndices,
      base.arraySegments,
      false,
    ).reduce();

    assert.strictEqual(legacy.isBottom(), false);
    assert.strictEqual(legacy.intervals.get("x").low, 1);
    assert.strictEqual(legacy.intervals.get("x").high, 5);
    assert.strictEqual(legacy.floatErrors.get("x").isTop(), true);
    assert.strictEqual(legacy.congruence.get("x").isTop(), true);
  });

  it("performs bidirectional Interval <-> Congruence tightening and detects contradictions", () => {
    const base = ReducedProductState.top(8);
    // [1, 10] ∩ (4ℤ + 2) -> [2, 10]
    const s = new ReducedProductState(
      base.intervals.set("x", new Interval(1, 10)),
      base.octagon,
      base.varIndices,
      base.arraySegments,
      false,
      base.tvpi,
      base.memory,
      base.knownBits,
      base.typestate,
      FloatErrorEnv.top(),
      CongruenceEnv.top().set("x", CongruenceValue.from(4, 2)),
    ).reduce();

    assert.strictEqual(s.isBottom(), false);
    assert.strictEqual(s.intervals.get("x").low, 2);
    assert.strictEqual(s.intervals.get("x").high, 10);

    // [3, 5] ∩ (4ℤ + 2) -> BOTTOM
    const contra = new ReducedProductState(
      base.intervals.set("x", new Interval(3, 5)),
      base.octagon,
      base.varIndices,
      base.arraySegments,
      false,
      base.tvpi,
      base.memory,
      base.knownBits,
      base.typestate,
      FloatErrorEnv.top(),
      CongruenceEnv.top().set("x", CongruenceValue.from(4, 2)),
    ).reduce();
    assert.strictEqual(contra.isBottom(), true);

    // Interval [5, 5] refines Congruence to 0ℤ + 5; [4, 4] ∩ (2ℤ + 1) -> BOTTOM
    const constRefined = new ReducedProductState(
      base.intervals.set("y", new Interval(5, 5)),
      base.octagon,
      base.varIndices,
    ).reduce();
    assert.strictEqual(constRefined.congruence.get("y").equals(CongruenceValue.const(5)), true);
  });

  it("performs bidirectional Interval <-> FloatError reduction and domain lattice composition", () => {
    const rpDomain = new ReducedProductDomain(8);
    const base1 = ReducedProductState.topContinuous(8);
    const base2 = ReducedProductState.topContinuous(8);

    const feSqrt = FloatErrorValue.interval(-1, 4, "float64").sqrt(); // [0, ~2], canBeNaN=true
    const s1 = new ReducedProductState(
      base1.intervals,
      base1.octagon,
      base1.varIndices,
      base1.arraySegments,
      false,
      base1.tvpi,
      base1.memory,
      base1.knownBits,
      base1.typestate,
      FloatErrorEnv.top().set("z", feSqrt),
      CongruenceEnv.top(),
    ).reduce();

    // FloatError -> Interval syncs total bounds ([realLo - maxAbsError, realHi + maxAbsError]) and NaN flag
    assert.strictEqual(s1.intervals.get("z").low, feSqrt.floatLo);
    assert.ok(s1.intervals.get("z").low <= 0 && s1.intervals.get("z").low >= -1e-15);
    assert.ok(s1.intervals.get("z").high >= 2);
    assert.strictEqual(s1.intervals.get("z").canBeNaN, true);

    // Interval -> FloatError tightens bounds
    const feWide = FloatErrorValue.interval(0, 10, "float64", 0.1);
    const s2 = new ReducedProductState(
      base2.intervals.set("z", new Interval(2, 5)),
      base2.octagon,
      base2.varIndices,
      base2.arraySegments,
      false,
      base2.tvpi,
      base2.memory,
      base2.knownBits,
      base2.typestate,
      FloatErrorEnv.top().set("z", feWide),
      CongruenceEnv.top(),
    ).reduce();

    assert.ok(s2.floatErrors.get("z").realLo >= 1.89 && s2.floatErrors.get("z").realLo <= 2);
    assert.ok(s2.floatErrors.get("z").realHi <= 5.11 && s2.floatErrors.get("z").realHi >= 5);

    // Disjoint FloatError vs Interval -> BOTTOM
    const sDisjoint = new ReducedProductState(
      IntervalEnvironment.top().set("z", new Interval(10, 12)),
      ReducedProductState.topContinuous(8).octagon,
      new Map(),
      new Map(),
      false,
      base2.tvpi,
      base2.memory,
      base2.knownBits,
      base2.typestate,
      FloatErrorEnv.top().set("z", FloatErrorValue.interval(0, 2, "float64", 0.1)),
      CongruenceEnv.top(),
    ).reduce();
    assert.strictEqual(sDisjoint.isBottom(), true);

    // Join & isLeq in ReducedProductDomain
    const joined = rpDomain.join(s1, s2);
    assert.strictEqual(rpDomain.isLeq(s1, joined), true);
    assert.strictEqual(rpDomain.isLeq(s2, joined), true);
    assert.strictEqual(joined.intervals.get("z").canBeNaN, true);
    assert.strictEqual(rpDomain.equals(joined, joined.clone()), true);
  });
});
