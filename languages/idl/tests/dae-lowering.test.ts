// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerIdlToDae } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/idl — DAEBuilder Lowering", () => {
  it("lowers 01-blackbody-planck/planck.pro into a real DAEBuilder arena", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-blackbody-planck/planck.pro"), "utf-8");
    const builder = new DAEBuilder();
    const res = lowerIdlToDae(src, builder);

    assert.equal(res.dae, builder);
    assert.ok(builder.getVarCount() >= 7, "Expected temp, lambda_um, rad, h, c, k, wl in DAE arena");
    assert.equal(res.equationCount, 5, "Expected 5 equations in planck_spectrum");
    assert.ok(res.parameterIndices.length >= 5, "Expected temp, lambda_um, h, c, k in parameterIndices");
    assert.ok(res.variableMap.has("temp"));
    assert.ok(res.variableMap.has("lambda_um"));
    assert.ok(res.variableMap.has("rad"));
    assert.ok(res.variableMap.has("h"));
    assert.ok(res.variableMap.has("c"));
    assert.ok(res.variableMap.has("k"));
    assert.ok(res.variableMap.has("wl"));
  });

  it("lowers 02-ndvi-grid/ndvi.idl with implicit DAEBuilder instantiation", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-ndvi-grid/ndvi.idl"), "utf-8");
    const res = lowerIdlToDae(src);

    assert.ok(res.dae.getVarCount() >= 4, "Expected red, nir, denom, ndvi variables");
    assert.equal(res.equationCount, 2, "Expected 2 lowered equations inside compute_ndvi");
    assert.ok(res.variableMap.has("red"));
    assert.ok(res.variableMap.has("nir"));
    assert.ok(res.variableMap.has("denom"));
    assert.ok(res.variableMap.has("ndvi"));
  });

  it("lowers array allocations and differential state updates into DAEBuilder", () => {
    const src = [
      "grid = FLTARR(16, 16)",
      "axis = FINDGEN(16)",
      "buf = DBLARR(8)",
      "k = 0.5",
      "dt = 0.01",
      "x = 1.0",
      "der_x = -k * x",
      "y = 2.0",
      "y = y + dt * (-k * y)",
      "END",
    ].join("\n");

    const res = lowerIdlToDae(src);
    assert.ok(res.dae.getVarCount() >= 7);
    assert.equal(res.stateVarIndices.length, 2, "Expected x and y registered as continuous states");
    assert.ok(res.equationCount >= 9);
    assert.ok(res.variableMap.has("grid"));
    assert.ok(res.variableMap.has("axis"));
    assert.ok(res.variableMap.has("buf"));
  });
});
