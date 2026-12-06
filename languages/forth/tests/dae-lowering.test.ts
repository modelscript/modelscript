// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerForthToDae } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/forth — Direct Linear-Memory DAE Lowering", () => {
  it("lowers 01-telescope-stepper/slew.fth into DAEBuilder with differential accumulator state", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-telescope-stepper/slew.fth"), "utf-8");
    const dae = new DAEBuilder(undefined, "TelescopeSlew");
    const res = lowerForthToDae(src, dae);

    assert.ok(res.dae.getVarCount() > 0);
    assert.equal(res.parameterIndices.length, 2);
    assert.equal(res.stateVarIndices.length, 1);
    assert.ok(res.equationCount >= 2);
    assert.ok(res.variableMap.has("MAX-RATE"));
    assert.ok(res.variableMap.has("GAIN"));
    assert.ok(res.variableMap.has("TARGET-AZ"));
    assert.ok(res.variableMap.has("CURR-AZ"));
    assert.ok(res.variableMap.has("ERR-AZ"));
  });

  it("lowers 02-pid-loop/pid.4th into a fresh default DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-loop/pid.4th"), "utf-8");
    const res = lowerForthToDae(src);

    assert.ok(res.dae.getVarCount() > 0);
    assert.equal(res.parameterIndices.length, 2);
    assert.equal(res.stateVarIndices.length, 1);
    assert.equal(res.equationCount, 2);
    assert.ok(res.variableMap.has("KP"));
    assert.ok(res.variableMap.has("KI"));
    assert.ok(res.variableMap.has("INTEGRAL"));
    assert.ok(res.variableMap.has("PID-OUT_err"));
    assert.ok(res.variableMap.has("PID-OUT"));
  });
});
