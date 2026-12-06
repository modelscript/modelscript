// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Algol60ErrorCode, lintAlgol60 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/algol60 — Static Analysis & Lints", () => {
  it("produces zero error diagnostics for both canonical ALGOL 60 examples", () => {
    const euler = fs.readFileSync(path.join(EXAMPLES_DIR, "01-euler-ode", "euler.alg"), "utf-8");
    const newton = fs.readFileSync(path.join(EXAMPLES_DIR, "02-newton-sqrt", "newton.a60"), "utf-8");

    const eulerErrors = lintAlgol60(euler).filter((d) => d.severity === "error");
    assert.equal(
      eulerErrors.length,
      0,
      `Expected 0 errors in euler.alg, got: ${eulerErrors.map((e) => e.message).join("; ")}`,
    );

    const newtonDiags = lintAlgol60(newton);
    assert.equal(
      newtonDiags.length,
      0,
      `Expected 0 diagnostics in newton.a60, got: ${newtonDiags.map((e) => e.message).join("; ")}`,
    );
  });

  it("detects unbalanced blocks (ALG601002) and syntax errors (ALG601001)", () => {
    const unclosed = "begin real x; x := 1.0;";
    const diags1 = lintAlgol60(unclosed);
    assert.ok(diags1.some((d) => d.id === Algol60ErrorCode.UNBALANCED_BLOCK.id));

    const badExpr = "begin real x; x := ; end";
    const diags2 = lintAlgol60(badExpr);
    assert.ok(diags2.some((d) => d.id === Algol60ErrorCode.SYNTAX_ERROR.id));
  });

  it("detects duplicate symbols (ALG602001), undefined symbols (ALG602002), and invalid proc specs (ALG603001/3002)", () => {
    const invalidProgram = `begin
  real x;
  integer x;
  real procedure f(a);
  value ghostVal; real ghostType;
  begin
    f := a + ghostVar;
  end;
  x := f(1.0);
end`;
    const diags = lintAlgol60(invalidProgram);
    assert.ok(
      diags.some((d) => d.id === Algol60ErrorCode.DUPLICATE_SYMBOL.id),
      "Expected ALG602001",
    );
    assert.ok(
      diags.some((d) => d.id === Algol60ErrorCode.UNDEFINED_SYMBOL.id),
      "Expected ALG602002",
    );
    assert.ok(
      diags.some((d) => d.id === Algol60ErrorCode.VALUE_SPEC_WITHOUT_PARAM.id),
      "Expected ALG603001",
    );
    assert.ok(
      diags.some((d) => d.id === Algol60ErrorCode.TYPE_SPEC_WITHOUT_PARAM.id),
      "Expected ALG603002",
    );
  });

  it("emits unused-variable warnings (ALG604001)", () => {
    const src = "begin real used, unusedVar; used := 2.0; end";
    const diags = lintAlgol60(src);
    assert.ok(diags.some((d) => d.id === Algol60ErrorCode.UNUSED_VARIABLE.id && d.severity === "warning"));
  });
});
