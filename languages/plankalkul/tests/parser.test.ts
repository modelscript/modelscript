// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parsePlankalkul } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/plankalkul — Cleanroom Plankalkul Parser", () => {
  it("parses 01-max-of-two/max2.pk with P1 header, guarded arrows, W, and Fin", () => {
    const max2Source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-max-of-two", "max2.pk"), "utf-8");
    const program = parsePlankalkul(max2Source, "max2.pk");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.name, "max2");
    assert.equal(program.comments.length, 1);
    assert.equal(program.comments[0]?.text, "Konrad Zuse Plankalkul (linearized)");
    assert.equal(program.plans.length, 1);

    const plan = program.plans[0];
    assert.ok(plan);
    assert.equal(plan.planId, "P1");
    assert.equal(plan.name, "max2");
    assert.equal(plan.hasFin, true);
    assert.deepEqual(
      plan.inputs.map((v) => v.name),
      ["V0", "V1"],
    );
    assert.equal(plan.inputs[0]?.typeAnnotation?.raw, "S1.16");
    assert.equal(plan.inputs[0]?.typeAnnotation?.bitWidth, 16);
    assert.deepEqual(
      plan.outputs.map((v) => v.name),
      ["R0"],
    );
    assert.equal(plan.assignments.length, 2);
    assert.equal(plan.assignments[0]?.target, "R0");
    assert.ok(plan.assignments[0]?.guard);
    assert.equal(plan.assignments[1]?.target, "R0");
    assert.ok(plan.assignments[1]?.guard);
  });

  it("parses 02-factorial/fact.plk with Z intermediates and counted W(V0) block", () => {
    const factSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-factorial", "fact.plk"), "utf-8");
    const program = parsePlankalkul(factSource, "fact.plk");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.name, "factorial");
    assert.equal(program.plans.length, 1);

    const plan = program.plans[0];
    assert.ok(plan);
    assert.equal(plan.planId, "P2");
    assert.equal(plan.hasFin, true);
    assert.deepEqual(
      plan.inputs.map((v) => v.name),
      ["V0"],
    );
    assert.deepEqual(
      plan.outputs.map((v) => v.name),
      ["R0"],
    );
    assert.deepEqual(
      plan.locals.map((v) => v.name),
      ["Z0", "Z1"],
    );
    assert.equal(plan.assignments.length, 5);
    assert.equal(plan.assignments[2]?.inLoop, true);
    assert.equal(plan.assignments[3]?.inLoop, true);
    assert.equal(plan.assignments[4]?.target, "R0");

    const loopStmt = plan.statements.find((s) => s.kind === "loop");
    assert.ok(loopStmt && loopStmt.kind === "loop");
    assert.equal(loopStmt.operator, "W");
    assert.ok(loopStmt.countExpr);
    assert.equal(loopStmt.body.length, 2);
  });

  it("parses semicolon comments, S0 bit types, and subscripted variables", () => {
    const src = `; Bit parity plan
P3 parity(V0[:S0], V1[:S1.8]) => R0[:S0]
  V0 => Z0[0] ; trailing comment
  Z0[0] => R0
Fin`;
    const program = parsePlankalkul(src, "parity.plankalkul");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.comments.length, 2);
    assert.equal(program.plans[0]?.inputs[0]?.typeAnnotation?.kind, "bit");
    assert.equal(program.plans[0]?.inputs[0]?.typeAnnotation?.bitWidth, 1);
    assert.equal(program.plans[0]?.assignments[0]?.indices?.length, 1);
  });
});
