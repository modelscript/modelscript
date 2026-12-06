// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintPlankalkul, PlankalkulErrorCode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/plankalkul — Static Analysis & Lints", () => {
  it("produces zero diagnostics for both canonical Plankalkul examples", () => {
    const max2 = fs.readFileSync(path.join(EXAMPLES_DIR, "01-max-of-two", "max2.pk"), "utf-8");
    const fact = fs.readFileSync(path.join(EXAMPLES_DIR, "02-factorial", "fact.plk"), "utf-8");

    const max2Diags = lintPlankalkul(max2);
    assert.equal(
      max2Diags.length,
      0,
      `Expected 0 diagnostics in max2.pk, got: ${max2Diags.map((d) => `${d.id}: ${d.message}`).join("; ")}`,
    );

    const factDiags = lintPlankalkul(fact);
    assert.equal(
      factDiags.length,
      0,
      `Expected 0 diagnostics in fact.plk, got: ${factDiags.map((d) => `${d.id}: ${d.message}`).join("; ")}`,
    );
  });

  it("detects unclosed plans (PLK1002) and syntax errors (PLK1001)", () => {
    const unclosed = "P1 unclosed(V0[:S1.16]) => R0[:S1.16]\n  V0 => R0\n";
    const diags1 = lintPlankalkul(unclosed);
    assert.ok(diags1.some((d) => d.id === PlankalkulErrorCode.UNCLOSED_PLAN.id));

    const badAssign = "P1 bad(V0[:S1.16]) => R0[:S1.16]\n  V0 =>\nFin";
    const diags2 = lintPlankalkul(badAssign);
    assert.ok(diags2.some((d) => d.id === PlankalkulErrorCode.SYNTAX_ERROR.id));
  });

  it("detects duplicate parameters (PLK2001), undefined variables (PLK2002), invalid types (PLK3001), and read-only Vorwert assignments (PLK3002)", () => {
    const invalid = `P1 broken(V0[:S1.0], V0[:S1.16]) => R0[:S1.16]
  1 => V0
  V9 + Z9 => R0
Fin`;
    const diags = lintPlankalkul(invalid);
    assert.ok(
      diags.some((d) => d.id === PlankalkulErrorCode.INVALID_TYPE_ANNOTATION.id),
      "Expected PLK3001",
    );
    assert.ok(
      diags.some((d) => d.id === PlankalkulErrorCode.DUPLICATE_PARAMETER.id),
      "Expected PLK2001",
    );
    assert.ok(
      diags.some((d) => d.id === PlankalkulErrorCode.READ_ONLY_INPUT_TARGET.id),
      "Expected PLK3002",
    );
    assert.ok(
      diags.some((d) => d.id === PlankalkulErrorCode.UNDEFINED_VARIABLE.id),
      "Expected PLK2002",
    );
  });

  it("emits unused-variable (PLK4001) and unassigned-result (PLK4002) warnings", () => {
    const src = `P1 warn(V0[:S1.16], V1[:S1.16]) => R0[:S1.16]
  V0 => Z0
Fin`;
    const diags = lintPlankalkul(src);
    assert.ok(diags.some((d) => d.id === PlankalkulErrorCode.UNUSED_VARIABLE.id && d.severity === "warning"));
    assert.ok(diags.some((d) => d.id === PlankalkulErrorCode.UNASSIGNED_RESULT.id && d.severity === "warning"));
  });
});
