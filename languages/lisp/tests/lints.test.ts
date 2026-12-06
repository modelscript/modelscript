// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LispErrorCode, lintLisp } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lisp — Static Analysis & Lints", () => {
  it("produces zero diagnostics for both canonical LISP 1.5 and Macsyma examples", () => {
    const polySource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-horner-poly", "poly.lsp"), "utf-8");
    const harmonicSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-macsyma-ode", "harmonic.mac"), "utf-8");

    const polyDiags = lintLisp(polySource);
    assert.equal(
      polyDiags.length,
      0,
      `Expected 0 diagnostics in poly.lsp, got: ${polyDiags.map((d) => d.message).join("; ")}`,
    );

    const harmonicDiags = lintLisp(harmonicSource);
    assert.equal(
      harmonicDiags.length,
      0,
      `Expected 0 diagnostics in harmonic.mac, got: ${harmonicDiags.map((d) => d.message).join("; ")}`,
    );
  });

  it("detects unbalanced parentheses (LISP1002) and unterminated block comments (LISP1003)", () => {
    const unclosedParen = "(SETQ A 1.0";
    const diags1 = lintLisp(unclosedParen);
    assert.ok(diags1.some((d) => d.id === LispErrorCode.UNBALANCED_PARENS.id));

    const unclosedComment = "/* unclosed comment\nomega : 1.0;";
    const diags2 = lintLisp(unclosedComment);
    assert.ok(diags2.some((d) => d.id === LispErrorCode.UNTERMINATED_COMMENT.id));
  });

  it("detects duplicate functions (LISP2001), undefined symbols (LISP2002), malformed special forms (LISP3001), and arity mismatches (LISP3002)", () => {
    const invalidSource = `
(DEFUN F (X) (+ X GHOST-VAR))
(DEFUN F (Y) (+ Y 1.0))
(SETQ ONLY-ONE-ARG)
(F 1.0 2.0)
bad : diff(x);
`;
    const diags = lintLisp(invalidSource);
    assert.ok(
      diags.some((d) => d.id === LispErrorCode.UNDEFINED_SYMBOL.id),
      "Expected LISP2002",
    );
    assert.ok(
      diags.some((d) => d.id === LispErrorCode.DUPLICATE_SYMBOL.id),
      "Expected LISP2001",
    );
    assert.ok(
      diags.some((d) => d.id === LispErrorCode.INVALID_SPECIAL_FORM.id),
      "Expected LISP3001",
    );
    assert.ok(
      diags.some((d) => d.id === LispErrorCode.ARITY_MISMATCH.id),
      "Expected LISP3002",
    );
  });

  it("emits unused local parameter warnings (LISP4001)", () => {
    const src = "(DEFUN G (X UNUSED-P) (+ X 1.0))";
    const diags = lintLisp(src);
    assert.ok(diags.some((d) => d.id === LispErrorCode.UNUSED_SYMBOL.id && d.severity === "warning"));
  });
});
