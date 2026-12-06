// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerLispToDae, parseLisp } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lisp — Direct DAE Arena Lowering", () => {
  it("lowers 01-horner-poly/poly.lsp into DAEBuilder with parameters and Horner polynomial equation", () => {
    const polySource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-horner-poly", "poly.lsp"), "utf-8");
    const program = parseLisp(polySource, "poly.lsp");
    const builder = new DAEBuilder();
    const res = lowerLispToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() >= 5, `Expected >= 5 variables, got ${res.dae.getVarCount()}`);
    assert.ok(res.parameterIndices.length === 3, "Expected 3 SETQ parameters (A0, A1, A2)");
    assert.ok(res.equationCount >= 1, "Expected DEFUN EVAL-POLY equation lowered");
    assert.ok(res.variableMap.has("A0"));
    assert.ok(res.variableMap.has("A1"));
    assert.ok(res.variableMap.has("A2"));
    assert.ok(res.variableMap.has("X"));
    assert.ok(res.variableMap.has("EVAL-POLY"));
  });

  it("creates a fresh DAEBuilder automatically and lowers 02-macsyma-ode/harmonic.mac via state-space reduction", () => {
    const harmonicSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-macsyma-ode", "harmonic.mac"), "utf-8");
    const res = lowerLispToDae(harmonicSource);

    assert.ok(res.dae.getVarCount() >= 4, "Expected omega, z0, x, and x_dot in DAEBuilder");
    assert.ok(res.parameterIndices.length >= 2, "Expected omega and z0 parameters");
    assert.ok(res.stateVarIndices.length >= 2, "Expected x and x_dot state variables for 2nd-order ODE");
    assert.ok(res.equationCount >= 2, "Expected reduced first-order ODE equations");
    assert.ok(res.variableMap.has("omega"));
    assert.ok(res.variableMap.has("z0"));
    assert.ok(res.variableMap.has("x"));
    assert.ok(res.variableMap.has("x_dot"));
  });
});
