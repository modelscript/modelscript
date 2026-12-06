// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AdaErrorCode } from "../src/errors.js";
import { lintAda } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ada — Semantic Linter", () => {
  it("produces zero diagnostics on valid Ada examples", () => {
    const imuSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-imu-filter", "imu_filter.adb"), "utf8");
    const ctrlSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-flight-control", "flight_ctrl.ads"), "utf8");

    assert.deepStrictEqual(lintAda(imuSrc), []);
    assert.deepStrictEqual(lintAda(ctrlSrc), []);
  });

  it("detects mismatched end labels (ADA1003) and missing semicolons (ADA1002)", () => {
    const bad = `
      package Demo is
        X : Float := 1.0
      end Wrong_Name;
    `;
    const diags = lintAda(bad);
    assert.ok(diags.some((d) => d.id === AdaErrorCode.MISSING_SEMICOLON.id));
    assert.ok(diags.some((d) => d.id === AdaErrorCode.MISMATCHED_END_LABEL.id));
  });

  it("detects duplicate declarations (ADA2001) and undefined symbols (ADA2002)", () => {
    const bad = `
      package body Dup_Test is
        Gain : Float := 1.0;
        Gain : Float := 2.0;
        procedure Run is
        begin
          Gain := Missing_Var + 1.0;
        end Run;
      end Dup_Test;
    `;
    const diags = lintAda(bad);
    assert.ok(diags.some((d) => d.id === AdaErrorCode.DUPLICATE_DECLARATION.id));
    assert.ok(diags.some((d) => d.id === AdaErrorCode.UNDEFINED_SYMBOL.id));
  });

  it("detects assignments to constants or 'in' parameters (ADA3001) and invalid ranges (ADA3002)", () => {
    const bad = `
      package body Safety_Violations is
        type Bad_Angle is digits 6 range 180.0 .. -180.0;
        K : constant Float := 0.5;
        procedure Step (Cmd : in Float) is
        begin
          K := 1.0;
          Cmd := 0.0;
        end Step;
      end Safety_Violations;
    `;
    const diags = lintAda(bad);
    assert.ok(diags.some((d) => d.id === AdaErrorCode.INVALID_RANGE_BOUNDS.id));
    const constErrors = diags.filter((d) => d.id === AdaErrorCode.CONSTANT_ASSIGNMENT.id);
    assert.strictEqual(constErrors.length, 2);
  });
});
