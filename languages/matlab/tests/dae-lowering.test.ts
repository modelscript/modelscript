// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerMatlabToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("Classic MATLAB Direct DAE Arena Lowering", () => {
  it("lowers the Lorenz ODE RHS M-file into a provided DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-lorenz-rhs", "lorenz_rhs.m"), "utf-8");
    const dae = new DAEBuilder(undefined, "LorenzRhs");
    const result = lowerMatlabToDae(src, dae);

    assert.strictEqual(result.dae, dae);
    assert.ok(dae.getVarCount() >= 9);
    assert.strictEqual(result.parameterIndices.length, 3);
    assert.strictEqual(result.stateVarIndices.length, 3);
    assert.strictEqual(result.equationCount, 6);
    assert.ok(result.variableMap.has("sigma"));
    assert.ok(result.variableMap.has("rho"));
    assert.ok(result.variableMap.has("beta"));
    assert.ok(result.variableMap.has("x1"));
    assert.ok(result.variableMap.has("x2"));
    assert.ok(result.variableMap.has("x3"));
    assert.ok(result.variableMap.has("dx"));
    assert.ok(result.variableMap.has("dy"));
    assert.ok(result.variableMap.has("dz"));
  });

  it("creates a DAEBuilder when omitted and lowers the PID control script", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-step", "pid_step.m"), "utf-8");
    const result = lowerMatlabToDae(src);

    assert.ok(result.dae.getVarCount() > 0);
    assert.ok(result.parameterIndices.length >= 4);
    assert.ok(result.stateVarIndices.length >= 1);
    assert.ok(result.equationCount >= 2);
    assert.ok(result.variableMap.has("kp"));
    assert.ok(result.variableMap.has("dt"));
    assert.ok(result.variableMap.has("y"));
    assert.ok(result.variableMap.has("u"));
  });
});
