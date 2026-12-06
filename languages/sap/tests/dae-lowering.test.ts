// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerSapToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/sap — DAE Arena Lowering", () => {
  it("lowers material stiffness E, joint count, frame element count, and dynamic ODE into DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-cantilever-beam", "cantilever.s2k"), "utf8");
    const builder = new DAEBuilder();
    const res = lowerSapToDae(src, builder);

    assert.strictEqual(res.dae, builder);
    assert.ok(builder.getVarCount() > 0, "Expected lowered variables in DAEBuilder");
    assert.ok(res.equationCount > 0, "Expected lowered equations");
    assert.strictEqual(builder.getEqCount(), res.equationCount);
    assert.ok(res.stateVarIndices.length >= 2, "Expected dynamic displacement & velocity state variables");
    assert.ok(res.parameterIndices.length >= 5, "Expected structural and material parameters");

    assert.ok(res.variableMap.has("E"));
    assert.ok(res.variableMap.has("joint_count"));
    assert.ok(res.variableMap.has("frame_count"));
    assert.ok(res.variableMap.has("MAT_STEEL_E"));
    assert.ok(res.variableMap.has("FRAME_1_K_AXIAL"));
    assert.ok(res.variableMap.has("total_stiffness"));
    assert.ok(res.variableMap.has("u_1"));
    assert.ok(res.variableMap.has("v_1"));
  });

  it("creates a fresh DAEBuilder when none is provided", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-two-story-frame", "frame.sap"), "utf8");
    const res = lowerSapToDae(src);

    assert.ok(res.dae.getVarCount() > 0);
    assert.ok(res.variableMap.has("FRAME_1_L"));
    assert.ok(res.variableMap.has("FRAME_2_L"));
    assert.ok(res.variableMap.has("FRAME_3_L"));
  });
});
