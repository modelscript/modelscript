// SPDX-License-Identifier: AGPL-3.0-or-later
import { Rational } from "@modelscript/runtime";
import assert from "node:assert";
import test from "node:test";
import { parseKermlExpression, type SysML2ExprAst } from "../src/evaluator.js";
import type { PropagatedDomain } from "../src/interval-propagator.js";
import { containsMultiTheoryConstruct, solveSysmlMultiTheoryConstraint } from "../src/sysml-theory-dispatcher.js";

test("SysML v2 Nelson-Oppen Multi-Theory Dispatcher", async (t) => {
  await t.test("containsMultiTheoryConstruct accurately distinguishes pure arithmetic from multi-theory ASTs", () => {
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("x + y <= 10 and z == 5")), false);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("sin(x) + abs(y) <= 5")), false);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("v [m/s] <= 30 [m/s]")), false);

    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression('s == "abc"')), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("length(s) == 4")), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression('s->startsWith("pre")')), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("a[i] == 10")), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("select(store(a, i, 5), j) == 5")), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("f(x) == f(y)")), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("bitand(x, 15) == 3")), true);
    assert.strictEqual(containsMultiTheoryConstruct(parseKermlExpression("bvDeclare(x, 8)")), true);

    const explicitIndexAst: SysML2ExprAst = {
      kind: "BinaryExpr",
      op: "==",
      left: {
        kind: "IndexExpr",
        target: { kind: "Identifier", name: "a" },
        index: { kind: "Identifier", name: "i" },
      },
      right: { kind: "NumberLiteral", value: 10, raw: "10" },
    };
    assert.strictEqual(containsMultiTheoryConstruct(explicitIndexAst), true);
  });

  await t.test("Strings: coupled equality, concatenation, length, and word predicates", () => {
    const unsatLen = solveSysmlMultiTheoryConstraint(undefined, parseKermlExpression('s == "abc" and length(s) == 4'));
    assert.strictEqual(unsatLen.handled, true);
    assert.strictEqual(unsatLen.status, "unsatisfiable");
    assert.ok(unsatLen.oracleUsed.includes("StringTheoryOracle"));

    const satLen = solveSysmlMultiTheoryConstraint(undefined, parseKermlExpression('s == "abc" and length(s) == 3'));
    assert.strictEqual(satLen.handled, true);
    assert.strictEqual(satLen.status, "satisfiable");
    assert.deepStrictEqual(satLen.witness?.["s"], { kind: "string", value: "abc" });

    const unsatConcat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('s == concat("ab", "cd") and length(s) == 5'),
    );
    assert.strictEqual(unsatConcat.handled, true);
    assert.strictEqual(unsatConcat.status, "unsatisfiable");

    const satConcat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('s == concat("ab", "cd") and length(s) == 4'),
    );
    assert.strictEqual(satConcat.handled, true);
    assert.strictEqual(satConcat.status, "satisfiable");
    assert.deepStrictEqual(satConcat.witness?.["s"], { kind: "string", value: "abcd" });

    const unsatSymConcat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("length(concat(a, b)) == 5 and length(a) == 2 and length(b) == 2"),
    );
    assert.strictEqual(unsatSymConcat.handled, true);
    assert.strictEqual(unsatSymConcat.status, "unsatisfiable");

    const unsatPrefix = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('startsWith("hello", "world")'),
    );
    assert.strictEqual(unsatPrefix.status, "unsatisfiable");

    const satPrefix = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('s->startsWith("pre") and s == "prefix"'),
    );
    assert.strictEqual(satPrefix.status, "satisfiable");

    const unsatContains = solveSysmlMultiTheoryConstraint(undefined, parseKermlExpression('contains("hello", "xyz")'));
    assert.strictEqual(unsatContains.status, "unsatisfiable");

    const unsatSuffix = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('endsWith("hello", "lo") and not endsWith("hello", "lo")'),
    );
    assert.strictEqual(unsatSuffix.status, "unsatisfiable");

    const unsatCoupledArith = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('s == "abc" and length(s) + 2 == n and n == 4'),
    );
    assert.strictEqual(unsatCoupledArith.status, "unsatisfiable");
  });

  await t.test("Arrays: read-over-write (ROW1/ROW2) and read congruence", () => {
    const unsatReadCong = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("i == j and a[i] == 10 and a[j] == 20"),
    );
    assert.strictEqual(unsatReadCong.handled, true);
    assert.strictEqual(unsatReadCong.status, "unsatisfiable");
    assert.ok(unsatReadCong.oracleUsed.includes("ArrayTheoryOracle"));

    const satDistinctIdx = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("i != j and a[i] == 10 and a[j] == 20"),
    );
    assert.strictEqual(satDistinctIdx.handled, true);
    assert.strictEqual(satDistinctIdx.status, "satisfiable");

    // Explicit IndexExpr AST (e.g. from KerML `a#(i)`)
    const explicitRow1Unsat: SysML2ExprAst = {
      kind: "BinaryExpr",
      op: "and",
      left: {
        kind: "BinaryExpr",
        op: "==",
        left: { kind: "Identifier", name: "i" },
        right: { kind: "Identifier", name: "j" },
      },
      right: {
        kind: "BinaryExpr",
        op: "==",
        left: {
          kind: "IndexExpr",
          target: {
            kind: "CallExpr",
            callee: "store",
            args: [
              { kind: "Identifier", name: "a" },
              { kind: "Identifier", name: "i" },
              { kind: "NumberLiteral", value: 42, raw: "42" },
            ],
          },
          index: { kind: "Identifier", name: "j" },
        },
        right: { kind: "NumberLiteral", value: 99, raw: "99" },
      },
    };
    const row1Res = solveSysmlMultiTheoryConstraint(undefined, explicitRow1Unsat);
    assert.strictEqual(row1Res.handled, true);
    assert.strictEqual(row1Res.status, "unsatisfiable");

    // ROW2: store(a, i, 42) preserves index j when i != j
    const row2Unsat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("b == store(a, i, 42) and i != j and a[j] == 10 and b[j] == 20"),
    );
    assert.strictEqual(row2Unsat.status, "unsatisfiable");

    const row2Sat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("b == store(a, i, 42) and i != j and a[j] == 10 and b[j] == 10"),
    );
    assert.strictEqual(row2Sat.status, "satisfiable");

    // Cross-theory String length + Array index coupling
    const crossStrArr = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('s == "abc" and a[length(s)] == 10 and a[3] == 20'),
    );
    assert.strictEqual(crossStrArr.status, "unsatisfiable");
  });

  await t.test("EUF: congruence closure over uninterpreted functions", () => {
    const unsatEuf = solveSysmlMultiTheoryConstraint(undefined, parseKermlExpression("x == y and f(x) != f(y)"));
    assert.strictEqual(unsatEuf.handled, true);
    assert.strictEqual(unsatEuf.status, "unsatisfiable");
    assert.ok(unsatEuf.oracleUsed.includes("EUF"));

    const satEuf = solveSysmlMultiTheoryConstraint(undefined, parseKermlExpression("f(x) == f(y)"));
    assert.strictEqual(satEuf.handled, true);
    assert.strictEqual(satEuf.status, "satisfiable");

    const unsatNestedEuf = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("x == y and f(g(x)) != f(g(y))"),
    );
    assert.strictEqual(unsatNestedEuf.status, "unsatisfiable");

    const unsatCoupledEuf = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("x == 5 and y == 5 and f(x) != f(y)"),
    );
    assert.strictEqual(unsatCoupledEuf.status, "unsatisfiable");

    const unsatBoolPredEuf = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("x == y and isValid(x) and not isValid(y)"),
    );
    assert.strictEqual(unsatBoolPredEuf.status, "unsatisfiable");
  });

  await t.test("BitVectors: width conflicts, bitmask contradictions, and unsigned bounds", () => {
    const widthConflict = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("bvDeclare(x, 8) and bvDeclare(x, 16)"),
    );
    assert.strictEqual(widthConflict.handled, true);
    assert.strictEqual(widthConflict.status, "unsatisfiable");
    assert.ok(widthConflict.oracleUsed.includes("BitVectorTheoryOracle"));

    const bitmaskConflict = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("bvDeclare(x, 8) and bitand(x, 1) == 1 and bitand(x, 1) == 0"),
    );
    assert.strictEqual(bitmaskConflict.handled, true);
    assert.strictEqual(bitmaskConflict.status, "unsatisfiable");

    const overflowConflict = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("bvDeclare(x, 8) and x == 300"),
    );
    assert.strictEqual(overflowConflict.handled, true);
    assert.strictEqual(overflowConflict.status, "unsatisfiable");

    const cmpConflict = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("bvDeclare(x, 8) and bvUlt(x, 10) and bvUlt(20, x)"),
    );
    assert.strictEqual(cmpConflict.handled, true);
    assert.strictEqual(cmpConflict.status, "unsatisfiable");

    const satBv = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("bvDeclare(x, 8) and bitand(x, 15) == 3 and bvUlt(x, 20)"),
    );
    assert.strictEqual(satBv.handled, true);
    assert.strictEqual(satBv.status, "satisfiable");
  });

  await t.test("Disjunctions, narrowedRanges integration, and soundness on unmodeled constructs", () => {
    const disjSat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('(s == "abc" and length(s) == 4) or (s == "abcd" and length(s) == 4)'),
    );
    assert.strictEqual(disjSat.status, "satisfiable");
    assert.deepStrictEqual(disjSat.witness?.["s"], { kind: "string", value: "abcd" });

    const disjUnsat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('(s == "abc" and length(s) == 4) or (x == y and f(x) != f(y))'),
    );
    assert.strictEqual(disjUnsat.status, "unsatisfiable");

    // Negated congruence implication is UNSAT
    const negatedImplies = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("not (x == y implies f(x) == f(y))"),
    );
    assert.strictEqual(negatedImplies.status, "unsatisfiable");

    // Unmodeled construct + otherwise-SAT formula MUST return "unknown" (never false "satisfiable")
    const unmodeledSatGuard = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("f(x) == f(y) and sin(x) == 2"),
    );
    assert.strictEqual(unmodeledSatGuard.handled, true);
    assert.strictEqual(unmodeledSatGuard.status, "unknown");

    // Unmodeled conjunct alongside UNSAT modeled core is soundly "unsatisfiable"
    const unmodeledWithUnsatCore = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression("x == y and f(x) != f(y) and sin(x) == 0"),
    );
    assert.strictEqual(unmodeledWithUnsatCore.handled, true);
    assert.strictEqual(unmodeledWithUnsatCore.status, "unsatisfiable");

    // Pure arithmetic delegates back (`handled: false`)
    const pureArith = solveSysmlMultiTheoryConstraint(undefined, parseKermlExpression("x + y <= 10"));
    assert.strictEqual(pureArith.handled, false);
    assert.strictEqual(pureArith.status, "unknown");

    // Pre-narrowed domain contradiction with string length
    const narrowed = new Map<string, PropagatedDomain>([
      ["n", { kind: "int", lo: 4n, hi: 10n }],
      ["m", { kind: "real", lo: { kind: "fin", value: new Rational(1n, 1n, true) }, hi: { kind: "posInf" } }],
    ]);
    const narrowedUnsat = solveSysmlMultiTheoryConstraint(
      undefined,
      parseKermlExpression('s == "abc" and length(s) == n'),
      undefined,
      narrowed,
    );
    assert.strictEqual(narrowedUnsat.handled, true);
    assert.strictEqual(narrowedUnsat.status, "unsatisfiable");
  });
});
