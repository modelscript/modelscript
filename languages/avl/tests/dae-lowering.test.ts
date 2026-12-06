// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerAvlToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/avl — DAE Arena Lowering", () => {
  it("lowers rectangular wing reference geometry and lift/drag equations into DAEBuilder", () => {
    const wingText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-rectangular-wing", "wing.avl"), "utf8");
    const dae = new DAEBuilder();
    const result = lowerAvlToDae(wingText, dae);

    assert.equal(result.dae, dae);
    assert.ok(dae.getVarCount() > 0, "Expected variables populated in DAEBuilder");
    assert.ok(result.equationCount >= 4, "Expected aerodynamic DAE equations");
    assert.ok(result.parameterIndices.length >= 7, "Expected reference geometry parameters");
    assert.ok(result.stateVarIndices.length >= 2, "Expected CL and CD aerodynamic variables");

    assert.ok(result.variableMap.has("Sref"));
    assert.ok(result.variableMap.has("Cref"));
    assert.ok(result.variableMap.has("Bref"));
    assert.ok(result.variableMap.has("Mach"));
    assert.ok(result.variableMap.has("CL"));
    assert.ok(result.variableMap.has("CD"));
    assert.ok(result.variableMap.has("AR"));
    assert.ok(result.variableMap.has("has_yduplicate"));
  });

  it("creates a DAEBuilder automatically when omitted and lowers XFOIL airfoil coordinates", () => {
    const airfoilText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-naca0012-airfoil", "naca0012.airfoil"), "utf8");
    const result = lowerAvlToDae(airfoilText);

    assert.ok(result.dae.getVarCount() > 0);
    assert.ok(result.equationCount >= 3);
    assert.ok(result.variableMap.has("airfoil_point_count"));
    assert.ok(result.variableMap.has("Cref"));
    assert.ok(result.variableMap.has("CL"));
    assert.ok(result.variableMap.has("CD"));
  });
});
