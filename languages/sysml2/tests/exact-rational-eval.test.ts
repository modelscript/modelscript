// SPDX-License-Identifier: AGPL-3.0-or-later

import { Rational } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateSysML2Constraint, evaluateSysML2Value } from "../src/evaluator.js";
import { formatSysML2Value } from "../src/exact-value.js";

describe("Exact Rational Arithmetic & Unit-Tagged Quantity Evaluation", () => {
  it("evaluates decimals with exact rational arithmetic (0.1 + 0.2 == 0.3)", () => {
    const sum = evaluateSysML2Value("0.1 + 0.2");
    assert.strictEqual(sum.kind, "rational");
    assert.strictEqual(formatSysML2Value(sum), "0.3");

    const cmp = evaluateSysML2Constraint("0.1 + 0.2 == 0.3");
    assert.strictEqual(cmp.verdict, "satisfied");
    assert.strictEqual(cmp.satisfied, true);

    const exactProd = evaluateSysML2Value("100 * 1.1");
    assert.strictEqual(exactProd.kind, "integer");
    assert.strictEqual(formatSysML2Value(exactProd), "110");
  });

  it("handles BigInt overflow-free integer arithmetic and reduced fractions", () => {
    const big = evaluateSysML2Value("100000000000000000000 * 100000000000000000000 + 1");
    assert.strictEqual(big.kind, "integer");
    if (big.kind === "integer") {
      assert.strictEqual(big.value, 10000000000000000000000000000000000000001n);
    }

    const third = evaluateSysML2Value("1 / 3");
    assert.strictEqual(third.kind, "rational");
    assert.strictEqual(formatSysML2Value(third), "1/3");
    assert.strictEqual(formatSysML2Value(third, { style: "decimal", digits: 4 }), "0.3333");
    assert.strictEqual(formatSysML2Value(third, { style: "approx", digits: 4 }), "≈0.3333");

    const pow3 = evaluateSysML2Value("(1 / 3) * 3");
    assert.strictEqual(pow3.kind, "integer");
    assert.strictEqual(formatSysML2Value(pow3), "1");
  });

  it("taints only transcendentals with approx doubles while keeping exact squares rational", () => {
    const exactSqrt = evaluateSysML2Value("sqrt(9 / 4)");
    assert.strictEqual(exactSqrt.kind, "rational");
    assert.strictEqual(formatSysML2Value(exactSqrt), "1.5");

    const approxSqrt = evaluateSysML2Value("sqrt(2)");
    assert.strictEqual(approxSqrt.kind, "approx");
  });

  it("rescales same-dimension quantities exactly and rejects mismatched dimensions", () => {
    const added = evaluateSysML2Value("2700 [mm] + 2 * (450 [mm])");
    assert.strictEqual(added.kind, "quantity");
    assert.strictEqual(formatSysML2Value(added), "3600 [mm]");

    const cmpUnits = evaluateSysML2Constraint("2700 [mm] + 900 [mm] > 3500 [mm]");
    assert.strictEqual(cmpUnits.verdict, "satisfied");

    const crossScale = evaluateSysML2Constraint("1500 [g] == 1.5 [kg]");
    assert.strictEqual(crossScale.verdict, "satisfied");

    const mismatch = evaluateSysML2Value("1 [kg] + 1 [mm]");
    assert.strictEqual(mismatch.kind, "undecided");
    if (mismatch.kind === "undecided") {
      assert.strictEqual(mismatch.reason, "dimension_mismatch");
    }

    const cmpMismatch = evaluateSysML2Constraint("1 [kg] < 1 [mm]");
    assert.strictEqual(cmpMismatch.verdict, "undecided");
  });

  it("formats Rational directly with exact, decimal, approx, mixed, parens, overline, and unicode modes", () => {
    const r = Rational.fromDecimalString("7/3");
    assert.strictEqual(r.format("exact"), "7/3");
    assert.strictEqual(r.format("decimal", 3), "2.333");
    assert.strictEqual(r.format("approx", 3), "≈2.333");
    assert.strictEqual(r.format("mixed"), "2 1/3");
    assert.strictEqual(r.format("parens"), "2.(3)");
    assert.strictEqual(r.format("overline"), "2.3\u0305");
    assert.strictEqual(r.format("unicode"), "2¹/₃");
  });
});
