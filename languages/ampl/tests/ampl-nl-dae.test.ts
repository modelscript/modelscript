// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  amplToModelica,
  instantiateAmpl,
  lowerAmplToDae,
  parseAmplModel,
  readSolResult,
  writeNlProblem,
} from "../src/index.js";

test("AMPL NL Writer — serializes flat problem into valid ASL .nl format", () => {
  const modelSrc = `
    var x1 >= 0, <= 10;
    var x2 >= 0, <= 10;

    maximize Profit:
      2 * x1 + 3 * x2;

    s.t. Capacity:
      x1 + 2 * x2 <= 8;
  `;

  const model = parseAmplModel(modelSrc);
  const problem = instantiateAmpl(model);
  const nlText = writeNlProblem(problem);

  // Check ASL header
  assert.ok(nlText.startsWith("g3 0 1 0"), "Should start with ASCII ASL header");
  assert.ok(nlText.includes("O0 1"), "Should include maximize objective header O0 1");
  assert.ok(nlText.includes("G0 2"), "Should include gradient with 2 entries");
  assert.ok(nlText.includes("J0 2"), "Should include constraint Jacobian with 2 entries");
  assert.ok(nlText.includes("r\n"), "Should include constraint bounds section");
  assert.ok(nlText.includes("b\n"), "Should include variable bounds section");
});

test("AMPL SOL Reader — parses .sol solution file format", () => {
  const solText = `
    optimal solution; objective 22
    Options
    3
    2
  `;

  const res = readSolResult(solText);
  assert.ok(res.message.includes("optimal solution"));
  assert.strictEqual(res.primalValues.length, 2);
  assert.strictEqual(res.primalValues[0], 3);
  assert.strictEqual(res.primalValues[1], 2);
});

test("AMPL DAE Lowering — lowers decision variables and equations to DAE arena", () => {
  const modelSrc = `
    var x >= 0;
    var y >= 0;

    minimize Cost:
      x + 2 * y;

    s.t. EqualBalance:
      x + y = 10;

    s.t. UpperBound:
      2 * x + y <= 15;
  `;

  const model = parseAmplModel(modelSrc);
  const problem = instantiateAmpl(model);
  const dae = lowerAmplToDae(problem);

  // First-class WASM optimization side-tables: x, y decision vars (no fake _obj/_slack vars)
  assert.strictEqual(dae.variables().length, 2);
  assert.strictEqual(dae.optimization.objectiveCount, 1);
  assert.strictEqual(dae.optimization.constraintCount, 2);
  const cons = dae.optimization.getConstraints();
  assert.strictEqual(cons[0]!.lb, 10);
  assert.strictEqual(cons[0]!.ub, 10);
  assert.strictEqual(cons[1]!.ub, 15);
  assert.strictEqual(dae.optimization.evalObjectives([5, 5])[0], 15);
  assert.strictEqual(dae.optimization.maxConstraintViolation([5, 5]), 0);
});

test("AMPL DAE Lowering — lowers quadratic and transcendental nonlinear expressions accurately", () => {
  const quadModel = parseAmplModel(`
    var x >= -10, <= 10;
    var y >= -10, <= 10;

    minimize QuadObj:
      (x - 3)^2 + (y - 4)^2;

    s.t. Disk:
      x^2 + y^2 <= 25;
  `);

  const quadProb = instantiateAmpl(quadModel);
  const quadDae = lowerAmplToDae(quadProb);

  // At (x=5, y=6): objective = (5-3)^2 + (6-4)^2 = 8 (must NOT double-count quadratic terms!)
  const qObj = quadDae.optimization.evalObjectives([5, 6])[0]!;
  assert.ok(Math.abs(qObj - 8) < 1e-9, `Expected exact quadratic objective 8, got ${qObj}`);
  // At (x=3, y=4): x^2 + y^2 = 25 <= 25 (feasible), at (x=4, y=4): 32 - 25 = 7 violation
  assert.strictEqual(quadDae.optimization.maxConstraintViolation([3, 4]), 0);
  assert.ok(Math.abs(quadDae.optimization.maxConstraintViolation([4, 4]) - 7) < 1e-9);

  const nlModel = parseAmplModel(`
    var x >= 0, <= 10;
    var y >= 0, <= 10;

    minimize NonlinObj:
      exp(x) + sin(y) + 2 * x * y;

    s.t. NonlinCap:
      sqrt(x + 1) + y^2 <= 10;
  `);

  const nlProb = instantiateAmpl(nlModel);
  const nlDae = lowerAmplToDae(nlProb);
  assert.strictEqual(nlDae.variables().length, 2);
  assert.strictEqual(nlDae.optimization.objectiveCount, 1);
  assert.strictEqual(nlDae.optimization.constraintCount, 1);

  const nlVal = nlDae.optimization.evalObjectives([1, 2])[0]!;
  const expectedNl = Math.exp(1) + Math.sin(2) + 4;
  assert.ok(Math.abs(nlVal - expectedNl) < 1e-9, `Expected ${expectedNl}, got ${nlVal}`);
  assert.strictEqual(nlDae.optimization.maxConstraintViolation([3, 2]), 0);
  const viol = nlDae.optimization.maxConstraintViolation([3, 3]);
  // sqrt(4) + 9 = 11 > 10 -> violation = 1
  assert.ok(Math.abs(viol - 1) < 1e-9, `Expected violation 1, got ${viol}`);
});

test("AMPL Modelica Projection — generates valid acausal Modelica optimization model", () => {
  const modelSrc = `
    var x1 >= 0, <= 10;
    var x2 >= 0, <= 10;

    maximize Profit:
      2 * x1 + 3 * x2;

    s.t. Capacity:
      x1 + 2 * x2 <= 8;
  `;

  const model = parseAmplModel(modelSrc);
  const problem = instantiateAmpl(model);
  const moText = amplToModelica(problem, { modelName: "ProductionModel" });

  assert.ok(moText.includes("model ProductionModel"));
  assert.ok(moText.includes("Real x1(min = 0, max = 10, start = 0)"));
  assert.ok(moText.includes("Real x2(min = 0, max = 10, start = 0)"));
  assert.ok(moText.includes("Real _obj_Profit"));
  assert.ok(moText.includes("equation"));
  assert.ok(moText.includes("_obj_Profit = 2 * x1 + 3 * x2;"));
  assert.ok(moText.includes("x1 + 2 * x2 <= 8;"));
  assert.ok(moText.includes("end ProductionModel;"));
});
