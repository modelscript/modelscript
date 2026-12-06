// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerAdaToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ada — DAE Arena Lowering", () => {
  it("lowers Example 1 (imu_filter.adb) constants, variables, parameters, and equation into DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-imu-filter", "imu_filter.adb"), "utf8");
    const builder = new DAEBuilder();
    const res = lowerAdaToDae(src, builder);

    assert.strictEqual(res.dae, builder);
    assert.ok(res.dae.getVarCount() >= 5);
    assert.strictEqual(res.parameterIndices.length, 2);
    assert.strictEqual(res.stateVarIndices.length, 1);
    assert.strictEqual(res.equationCount, 1);
    assert.strictEqual(res.dae.getEqCount(), 1);

    assert.ok(res.variableMap.has("Alpha"));
    assert.ok(res.variableMap.has("Dt"));
    assert.ok(res.variableMap.has("Pitch"));
    assert.ok(res.variableMap.has("Gyro_Rate"));
    assert.ok(res.variableMap.has("Accel_Angle"));
  });

  it("creates a default DAEBuilder when omitted and supports derivative conventions", () => {
    const src = `
      package body Integrator is
        Tau : constant Float := 0.5;
        Pos : Float := 0.0;
        Vel : Float := 2.0;
        procedure Step is
        begin
          der_Pos := Vel / Tau;
        end Step;
      end Integrator;
    `;
    const res = lowerAdaToDae(src);
    assert.ok(res.dae.getVarCount() >= 3);
    assert.strictEqual(res.parameterIndices.length, 1);
    assert.strictEqual(res.stateVarIndices.length, 2);
    assert.strictEqual(res.equationCount, 1);
  });
});
