// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAlgol60 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/algol60 — Cleanroom ALGOL 60 Parser", () => {
  it("parses 01-euler-ode/euler.alg with declarations, comments, and for-step-until loop", () => {
    const eulerSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-euler-ode", "euler.alg"), "utf-8");
    const program = parseAlgol60(eulerSource, "euler.alg");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.hasProgramBlock, true);
    assert.equal(program.comments.length, 1);
    assert.equal(program.comments[0]?.text, "ALGOL 60 Euler Stepper");

    const varNames = program.declarations.filter((d) => d.kind === "var").map((d) => d.name);
    assert.deepEqual(varNames, ["y", "dy", "dt", "t", "n", "i"]);

    assert.equal(program.assignments.length, 5);
    assert.equal(program.assignments[0]?.target, "y");
    assert.equal(program.assignments[0]?.inLoop, false);
    assert.equal(program.assignments[3]?.target, "dy");
    assert.equal(program.assignments[3]?.inLoop, true);
    assert.equal(program.assignments[4]?.target, "y");
    assert.equal(program.assignments[4]?.inLoop, true);

    const forStmt = program.statements.find((s) => s.kind === "for");
    assert.ok(forStmt && forStmt.kind === "for");
    assert.equal(forStmt.variable, "i");
    assert.ok(forStmt.stepExpr);
    assert.ok(forStmt.untilExpr);
  });

  it("parses 02-newton-sqrt/newton.a60 with typed procedure, value spec, and local block", () => {
    const newtonSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-newton-sqrt", "newton.a60"), "utf-8");
    const program = parseAlgol60(newtonSource, "newton.a60");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.hasProgramBlock, true);
    assert.equal(program.procedures.length, 1);

    const proc = program.procedures[0];
    assert.ok(proc);
    assert.equal(proc.name, "sqrt_nr");
    assert.equal(proc.returnType, "real");
    assert.deepEqual(proc.params, ["x"]);
    assert.deepEqual(proc.valueParams, ["x"]);
    assert.equal(proc.paramTypes["x"], "real");
    assert.equal(proc.declarations.length, 1);
    assert.equal(proc.declarations[0]?.name, "g");
    assert.equal(program.assignments.length, 3);
    assert.equal(program.assignments[2]?.target, "sqrt_nr");
    assert.equal(program.assignments[2]?.inProcedure, true);
  });

  it("parses array bounds, Boolean declarations, and conditional expressions", () => {
    const src = `begin
  own Boolean flag;
  real array A[1:10, 0:4];
  integer k;
  flag := true;
  k := if flag then 1 else 2;
  A[1, 0] := 3.5;
end`;
    const program = parseAlgol60(src, "arrays.alg");
    assert.equal(program.parseDiagnostics.length, 0);
    const arr = program.declarations.find((d) => d.kind === "array");
    assert.ok(arr && arr.kind === "array");
    assert.equal(arr.name, "A");
    assert.equal(arr.elementType, "real");
    assert.equal(arr.bounds.length, 2);
  });
});
