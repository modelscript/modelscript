// SPDX-License-Identifier: AGPL-3.0-or-later

import { Causality, DAEBuilder, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerOmolaToDae } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/omola — Direct DAE Arena Lowering", () => {
  it("lowers ThermalTank with parameters, variables, and T' derivative into DAEBuilder", () => {
    const tankSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-thermal-tank", "tank.om"), "utf-8");
    const dae = new DAEBuilder();
    const res = lowerOmolaToDae(tankSource, dae);

    assert.equal(res.dae, dae);
    assert.equal(res.parameterIndices.length, 3);
    assert.equal(res.stateVarIndices.length, 1);
    assert.equal(res.equationCount, 2);
    assert.equal(dae.getVarCount(), 5);
    assert.equal(dae.getEqCount(), 2);

    const tIdx = res.variableMap.get("T");
    const cIdx = res.variableMap.get("C");
    assert.ok(tIdx !== undefined);
    assert.ok(cIdx !== undefined);
    assert.equal(res.stateVarIndices[0], tIdx);
    assert.equal(dae.getVarVariability(cIdx), Variability.Parameter);
    assert.equal(dae.getVarStartValue(cIdx), 4200.0);
  });

  it("lowers DCMotor with Input terminal, 5 parameters, and coupled i'/omega' states", () => {
    const motorSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dc-motor", "motor.omola"), "utf-8");
    const res = lowerOmolaToDae(motorSource);

    assert.equal(res.parameterIndices.length, 5);
    assert.equal(res.stateVarIndices.length, 2);
    assert.equal(res.equationCount, 2);
    assert.ok(res.dae.getVarCount() >= 8);
    assert.equal(res.dae.getEqCount(), 2);

    const vinIdx = res.variableMap.get("Vin");
    const iIdx = res.variableMap.get("i");
    const omegaIdx = res.variableMap.get("omega");
    assert.ok(vinIdx !== undefined);
    assert.ok(iIdx !== undefined);
    assert.ok(omegaIdx !== undefined);
    assert.ok(res.stateVarIndices.includes(iIdx));
    assert.ok(res.stateVarIndices.includes(omegaIdx));

    const bridge = res.dae as DAEBuilder;
    assert.equal(bridge.getVarCausality(vinIdx), Causality.Input);
  });
});
