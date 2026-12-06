// SPDX-License-Identifier: AGPL-3.0-or-later

import { Rational } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import {
  collectExpressionIdentifiers,
  evaluateSysML2Constraint,
  evaluateSysML2Expression,
  evaluateSysML2Value,
  formatSysML2Expr,
  parseKermlExpression,
  parseSysML2Expression,
  rewriteExpressionIdentifiers,
} from "../src/evaluator.js";
import type { PropagatedDomain } from "../src/interval-propagator.js";
import { verifyQuantifiedSysmlConstraint } from "../src/sysml-quantifier-engine.js";

test("parser & AST helpers support prefix forall/exists without breaking arrow methods", () => {
  const q1 = parseKermlExpression("forall x : Real | x >= 0 implies 2 * x + 1 >= 1");
  assert.equal(q1.kind, "QuantifiedExpr");
  if (q1.kind === "QuantifiedExpr") {
    assert.equal(q1.quantifier, "forall");
    assert.equal(q1.varName, "x");
    assert.equal(q1.varType, "Real");
  }
  assert.equal(formatSysML2Expr(q1), "forall x : Real | x >= 0 implies 2 * x + 1 >= 1");
  assert.deepEqual(Array.from(collectExpressionIdentifiers(q1)), []);

  // Chained quantifiers and free variables
  const q2 = parseKermlExpression("forall x : Real | exists y : Real | x + y == offset");
  assert.deepEqual(Array.from(collectExpressionIdentifiers(q2)), ["offset"]);

  // Capture-avoiding identifier rewrite: bound `x` must NOT be renamed, free `offset` MUST be renamed
  const rewritten = rewriteExpressionIdentifiers(q2, [
    ["x", "renamedX"],
    ["offset", "bias"],
  ]);
  assert.equal(formatSysML2Expr(rewritten), "forall x : Real | exists y : Real | x + y == bias");

  // Parenthesized & semicolon & comma variants
  const qParen = parseKermlExpression("forall (x : Integer) x >= 0");
  assert.equal(formatSysML2Expr(qParen), "forall x : Integer | x >= 0");

  const qSemi = parseSysML2Expression("forall x : Real; x >= 0", false);
  assert.equal(formatSysML2Expr(qSemi), "forall x : Real | x >= 0");

  const qMulti = parseKermlExpression("forall x : Real, y : Real | x + y >= 0");
  assert.equal(formatSysML2Expr(qMulti), "forall x : Real | forall y : Real | x + y >= 0");

  // Arrow collection methods remain completely unaffected
  const arrowForAll = parseKermlExpression("items->forAll { in x; x > 0 }");
  assert.equal(arrowForAll.kind, "ArrowExpr");
  if (arrowForAll.kind === "ArrowExpr") {
    assert.equal(arrowForAll.fn, "forAll");
    assert.equal(arrowForAll.lambda?.params[0], "x");
  }
  const arrowExists = parseKermlExpression("items->exists { in y; y < 0 }");
  assert.equal(arrowExists.kind, "ArrowExpr");

  // Concrete evaluation: finite Boolean quantifiers decide, infinite quantifiers return undecided
  assert.deepEqual(evaluateSysML2Value("forall b : Boolean | b or not b", {}), { kind: "boolean", value: true });
  assert.deepEqual(evaluateSysML2Value("exists b : Boolean | b and not b", {}), { kind: "boolean", value: false });
  assert.equal(evaluateSysML2Expression("forall b : Boolean | b or not b", {}), true);
  assert.equal(evaluateSysML2Constraint("forall x : Real | x >= 0", {}).verdict, "undecided");
});

test("proves universal real invariant: forall x : Real | x >= 0 implies 2 * x + 1 >= 1", () => {
  const ast = parseKermlExpression("forall x : Real | x >= 0 implies 2 * x + 1 >= 1");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
});

test("proves universal integer invariant: forall n : Integer | n >= 1 implies n + 1 >= 2", () => {
  const ast = parseKermlExpression("forall n : Integer | n >= 1 implies n + 1 >= 2");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
});

test("proves universal nonlinear real invariant: forall x : Real | x * x + 1 > 0", () => {
  const ast = parseKermlExpression("forall x : Real | x * x + 1 > 0");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
});

test("refutes false universal with exact verified counterexample: forall x : Real | x >= 0 implies x * x >= x", () => {
  const ast = parseKermlExpression("forall x : Real | x >= 0 implies x * x >= x");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "violated");
  assert.ok(res.counterexample, "Expected counterexample witness");
  const xVal = res.counterexample.x;
  assert.ok(xVal, "Expected counterexample value for x");
  const num =
    xVal.kind === "rational" ? xVal.value.toNumber() : xVal.kind === "integer" ? Number(xVal.value) : Number.NaN;
  assert.ok(num > 0 && num < 1, `Expected 0 < x < 1 counterexample, got ${num}`);
  // Double-check counterexample directly against body evaluator
  const evalCheck = evaluateSysML2Constraint("x >= 0 implies x * x >= x", { x: xVal });
  assert.equal(evalCheck.verdict, "violated");
});

test("proves existential integer constraint with exact witness: exists y : Integer | y > 5 and y < 7", () => {
  const ast = parseKermlExpression("exists y : Integer | y > 5 and y < 7");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
  assert.deepEqual(res.witness?.y, { kind: "integer", value: 6n });
});

test("refutes impossible existential constraint: exists x : Real | x > 10 and x < 5", () => {
  const ast = parseKermlExpression("exists x : Real | x > 10 and x < 5");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "violated");
});

test("proves alternated quantifier over Reals via symbolic Skolemization: forall x : Real | exists y : Real | x + y == 0", () => {
  const ast = parseKermlExpression("forall x : Real | exists y : Real | x + y == 0");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
});

test("proves inequality alternated quantifier: forall x : Real | exists y : Real | y > x and y < x + 2", () => {
  const ast = parseKermlExpression("forall x : Real | exists y : Real | y > x and y < x + 2");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
});

test("refutes alternated quantifier over Integers via MBQI odd counterexample: forall x : Integer | exists y : Integer | 2 * y == x", () => {
  const ast = parseKermlExpression("forall x : Integer | exists y : Integer | 2 * y == x");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "violated");
  assert.ok(res.counterexample?.x, "Expected odd integer counterexample for x");
  assert.equal(res.counterexample.x.kind, "integer");
  if (res.counterexample.x.kind === "integer") {
    assert.equal(Math.abs(Number(res.counterexample.x.value % 2n)), 1);
  }
});

test("proves exists-forall additive identity: exists x : Real | forall y : Real | x + y == y", () => {
  const ast = parseKermlExpression("exists x : Real | forall y : Real | x + y == y");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast);
  assert.equal(res.verdict, "satisfied");
  assert.ok(res.witness?.x);
});

test("respects narrowedRanges on free parameters inside quantified constraints", () => {
  const narrowedRanges = new Map<string, PropagatedDomain>([
    [
      "minOffset",
      {
        kind: "real",
        lo: { kind: "fin", value: new Rational(5n, 1n, true) },
        hi: { kind: "fin", value: new Rational(10n, 1n, true) },
      },
    ],
  ]);
  const ast = parseKermlExpression("forall x : Real | x >= 0 implies x + minOffset >= 5");
  const res = verifyQuantifiedSysmlConstraint(undefined, ast, undefined, narrowedRanges);
  assert.equal(res.verdict, "satisfied");
});
