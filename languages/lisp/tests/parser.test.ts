// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseLisp } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lisp — Cleanroom LISP 1.5 & Macsyma Parser", () => {
  it("parses 01-horner-poly/poly.lsp with SETQ bindings, DEFUN, and semicolon comment", () => {
    const polySource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-horner-poly", "poly.lsp"), "utf-8");
    const program = parseLisp(polySource, "poly.lsp");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.dialect, "lisp");
    assert.equal(program.comments.length, 1);
    assert.equal(program.comments[0]?.style, "semicolon");
    assert.equal(program.comments[0]?.text, "LISP 1.5 Horner Polynomial Evaluation");

    assert.equal(program.assignments.length, 3);
    assert.deepEqual(
      program.assignments.map((a) => a.target),
      ["A0", "A1", "A2"],
    );
    assert.equal(program.assignments[1]?.value.kind, "number");
    if (program.assignments[1]?.value.kind === "number") {
      assert.equal(program.assignments[1].value.value, -2.0);
    }

    assert.equal(program.functions.length, 1);
    const fn = program.functions[0];
    assert.ok(fn);
    assert.equal(fn.name, "EVAL-POLY");
    assert.deepEqual(fn.params, ["X"]);
    assert.equal(fn.body.length, 1);
    assert.equal(fn.body[0]?.kind, "binary");
  });

  it("parses 02-macsyma-ode/harmonic.mac with block comment, bindings, quoted 'diff, and ode2", () => {
    const harmonicSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-macsyma-ode", "harmonic.mac"), "utf-8");
    const program = parseLisp(harmonicSource, "harmonic.mac");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.dialect, "macsyma");
    assert.equal(program.comments.length, 1);
    assert.equal(program.comments[0]?.style, "block");
    assert.equal(program.comments[0]?.text, "Macsyma Symbolic Differential Equation");

    assert.equal(program.assignments.length, 4);
    assert.deepEqual(
      program.assignments.map((a) => a.target),
      ["omega", "z0", "eq", "sol"],
    );

    assert.equal(program.equations.length, 1);
    const eq = program.equations[0];
    assert.ok(eq);
    assert.equal(eq.name, "eq");
    assert.equal(eq.lhs.kind, "binary");
    if (eq.lhs.kind === "binary") {
      assert.equal(eq.lhs.op, "+");
      assert.equal(eq.lhs.left.kind, "diff");
      if (eq.lhs.left.kind === "diff") {
        assert.equal(eq.lhs.left.variable, "t");
        assert.equal(eq.lhs.left.order, 2);
        assert.equal(eq.lhs.left.quoted, true);
      }
    }
  });

  it("parses LAMBDA, COND, LET, integrate, and solve special forms", () => {
    const src = `
(DEFUN STEP-RESP (X)
  (LET ((K 2.0))
    (COND ((< X 0.0) 0.0)
          (T (* K X)))))
(SETQ F (LAMBDA (U) (+ U 1.0)))
area : integrate(x^2, x, 0, 1);
root : solve(x^2 - 4 = 0, x);
`;
    const program = parseLisp(src, "mixed.lsp");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.dialect, "mixed");
    assert.equal(program.functions.length, 1);
    assert.equal(program.functions[0]?.body[0]?.kind, "let");
    assert.equal(program.assignments[0]?.value.kind, "lambda");
    assert.equal(program.assignments[1]?.value.kind, "integrate");
    assert.equal(program.assignments[2]?.value.kind, "solve");
  });
});
