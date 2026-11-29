// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { buildLpProblem, instantiateAmpl, parseAmplData, parseAmplModel, solveAmpl } from "../src/index.js";

test("AMPL LP Solver — solves 2-variable linear production planning LP", async () => {
  const modelSrc = `
    var x1 >= 0;
    var x2 >= 0;

    maximize Profit:
      3 * x1 + 5 * x2;

    s.t. Labor:
      x1 <= 4;

    s.t. Machine:
      2 * x2 <= 12;

    s.t. Resource:
      3 * x1 + 2 * x2 <= 18;
  `;

  const model = parseAmplModel(modelSrc);
  const problem = instantiateAmpl(model);
  const result = await solveAmpl(problem);

  assert.strictEqual(result.status, "OPTIMAL");
  assert.ok(Math.abs(result.objectiveValue - 36) < 1e-4, `Expected profit 36, got ${result.objectiveValue}`);
  assert.ok(Math.abs(result.variables["x1"]! - 2) < 1e-4, `Expected x1=2, got ${result.variables["x1"]}`);
  assert.ok(Math.abs(result.variables["x2"]! - 6) < 1e-4, `Expected x2=6, got ${result.variables["x2"]}`);
});

test("AMPL LP Solver — solves Dantzig diet problem", async () => {
  const modSrc = `
    set FOOD;
    set NUTR;

    param cost {FOOD} >= 0;
    param min_req {NUTR} >= 0;
    param content {NUTR, FOOD} >= 0;

    var Buy {FOOD} >= 0;

    minimize Total_Cost:
      sum {j in FOOD} cost[j] * Buy[j];

    subject to Requirement {i in NUTR}:
      sum {j in FOOD} content[i, j] * Buy[j] >= min_req[i];
  `;

  const datSrc = `
    set FOOD := BREAD MILK CHEESE ;
    set NUTR := CAL PRO ;

    param cost :=
      BREAD  2.0
      MILK   3.0
      CHEESE 2.5 ;

    param min_req :=
      CAL 2000
      PRO   50 ;

    param content :
             BREAD MILK CHEESE :=
      CAL     1000  500   800
      PRO       20   30    25 ;
  `;

  const model = parseAmplModel(modSrc);
  const data = parseAmplData(datSrc);
  const problem = instantiateAmpl(model, data);
  const result = await solveAmpl(problem);

  assert.strictEqual(result.status, "OPTIMAL");
  assert.ok(result.objectiveValue > 0);
  assert.ok(result.variables["Buy[BREAD]"] !== undefined);
  assert.ok(result.variables["Buy[MILK]"] !== undefined);
  assert.ok(result.variables["Buy[CHEESE]"] !== undefined);
});

test("AMPL LP CSC Builder — constructs sparse CSC LpProblem with negated maximize coeffs and shifted constants", () => {
  const model = parseAmplModel(`
    var x1 >= 0, <= 10;
    var x2 >= 1;

    maximize Obj:
      3 * x1 + 2 * x2 + 10;

    s.t. C1:
      x1 + x2 <= 4;

    s.t. C2:
      x1 + 3 * x2 <= 6;
  `);
  const problem = instantiateAmpl(model);
  // Inject a constant offset on C1 and a dropped constraint to verify CSC handling
  problem.constraints[0]!.expr.constant = 1;
  problem.constraints.push({
    id: 2,
    name: "DroppedCon",
    expr: { constant: 0, linearTerms: [{ varId: 0, coeff: 99 }] },
    lb: -10,
    ub: 10,
    dropped: true,
  });

  const lp = buildLpProblem(problem);
  assert.strictEqual(lp.nVars, 2);
  assert.strictEqual(lp.nConstraints, 2);
  assert.deepStrictEqual(lp.objCoeffs, [-3, -2]);
  assert.deepStrictEqual(lp.varLB, [0, 1]);
  assert.strictEqual(lp.varUB[0], 10);
  assert.ok(lp.varUB[1]! >= 1e19);
  assert.strictEqual(lp.conUB[0], 3); // 4 - constant(1)
  assert.strictEqual(lp.conUB[1], 6);
  assert.deepStrictEqual(lp.A.colPointers, [0, 2, 4]);
  assert.deepStrictEqual(lp.A.rowIndices, [0, 1, 0, 1]);
  assert.deepStrictEqual(lp.A.values, [1, 1, 1, 3]);
  assert.strictEqual(lp.isInteger, undefined);
});

test("AMPL LP Solver — solves bounded LP via COIN-OR WASM clp() with objective constant and pure-js parity", async () => {
  const model = parseAmplModel(`
    var x1 >= 0, <= 100;
    var x2 >= 0, <= 100;

    maximize Profit:
      3 * x1 + 2 * x2 + 10;

    s.t. C1:
      x1 + x2 <= 4;

    s.t. C2:
      x1 + 3 * x2 <= 6;
  `);
  const problem = instantiateAmpl(model);
  const wasmRes = await solveAmpl(problem, { solver: "clp" });
  const jsRes = await solveAmpl(problem, { solver: "pure-js" });

  assert.strictEqual(wasmRes.status, "OPTIMAL");
  assert.strictEqual(jsRes.status, "OPTIMAL");
  // Optimal: x1 = 4, x2 = 0, Profit = 3*4 + 2*0 + 10 = 22
  assert.ok(Math.abs(wasmRes.objectiveValue - 22) < 1e-4, `Expected 22, got ${wasmRes.objectiveValue}`);
  assert.ok(Math.abs(wasmRes.objectiveValue - jsRes.objectiveValue) < 1e-4);
  assert.ok(Math.abs(wasmRes.variables["x1"]! - 4) < 1e-4);
  assert.ok(Math.abs(wasmRes.variables["x2"]! - 0) < 1e-4);
  assert.ok(wasmRes.message.includes("COIN-OR CLP WASM"), `Unexpected message: ${wasmRes.message}`);
});
