// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerBondgraphToDae } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/bondgraph — Direct DAEBuilder Lowering", () => {
  it("lowers SeriesRLC into DAEBuilder with I/C storage states and 1-junction equations", () => {
    const rlcText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-rlc-oscillator", "rlc.bg"), "utf8");
    const dae = new DAEBuilder();
    const res = lowerBondgraphToDae(rlcText, dae);

    assert.equal(res.dae, dae);
    assert.ok(dae.getVarCount() > 0, "Expected populated DAEBuilder variables");
    assert.equal(dae.getEqCount(), res.equationCount);
    assert.equal(res.stateVarIndices.length, 2, "Expected 2 storage states (L1_p and C1_q)");
    assert.equal(res.parameterIndices.length, 4, "Expected 4 parameters (Vin, R1, L1, C1)");
    assert.equal(res.equationCount, 11, "Expected exact square 11-equation DAE for SeriesRLC");

    assert.ok(res.variableMap.has("L1_p"));
    assert.ok(res.variableMap.has("C1_q"));
    assert.ok(res.variableMap.has("J1_f"));
    assert.ok(res.variableMap.has("b1_e"));
    assert.ok(res.variableMap.has("b1_f"));
  });

  it("lowers MotorDrive electromechanical gyrator model into a fresh default DAEBuilder", () => {
    const motorText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dc-transducer", "transducer.enp"), "utf8");
    const res = lowerBondgraphToDae(motorText);

    assert.ok(res.dae.getVarCount() >= 24);
    assert.equal(res.dae.getEqCount(), res.equationCount);
    assert.equal(res.stateVarIndices.length, 2, "Expected 2 inertia states (La_p and Jm_p)");
    assert.equal(res.parameterIndices.length, 6, "Expected 6 parameters");
    assert.equal(res.equationCount, 18, "Expected exact square 18-equation DAE for MotorDrive");

    assert.ok(res.variableMap.has("La_p"));
    assert.ok(res.variableMap.has("Jm_p"));
    assert.ok(res.variableMap.has("Elec_f"));
    assert.ok(res.variableMap.has("Mech_f"));
  });

  it("lowers 0-junctions, SF flow sources, TF transformers, and INCON start values", () => {
    const src = `SYSTEM HydraulicGear
INCON C1_q = 1.25
SF Qsrc = 0.5
TF Gear = 3.0
C C1 = 0.02
R Rload = 5.0
JUNCTION 0 P0
JUNCTION 1 S1
BOND Qsrc -> P0
BOND P0 -> Gear
BOND Gear -> S1
BOND S1 -> C1
BOND S1 -> Rload
END
`;
    const res = lowerBondgraphToDae(src);
    assert.equal(res.stateVarIndices.length, 1);
    assert.ok(res.variableMap.has("P0_e"));
    assert.ok(res.variableMap.has("S1_f"));
    assert.ok(res.variableMap.has("C1_q"));

    const cStateIdx = res.variableMap.get("C1_q")!;
    assert.equal((res.dae as DAEBuilder).getVarStartValue(cStateIdx), 1.25);
    assert.equal(res.equationCount, 13);
  });
});
