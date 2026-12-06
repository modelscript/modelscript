// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerVtkToDae } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/vtk — Direct DAE Arena Lowering", () => {
  it("lowers 01-quad-plate/plate.vtk into DAEBuilder with mesh & temperature parameters", () => {
    const plate = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");
    const builder = new DAEBuilder();
    const res = lowerVtkToDae(plate, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() > 0, "Expected variables populated in DAEBuilder");
    assert.ok(res.parameterIndices.length >= 10, "Expected mesh, bounds, and scalar summary parameters");
    assert.equal(res.stateVarIndices.length, 1, "Expected 1 scalar state variable (temperature_mean_state)");
    assert.equal(
      res.equationCount,
      3,
      "Expected total_entities + temperature_mean_state + temperature_range equations",
    );

    assert.ok(res.variableMap.has("point_count"));
    assert.ok(res.variableMap.has("cell_count"));
    assert.ok(res.variableMap.has("temperature_min"));
    assert.ok(res.variableMap.has("temperature_max"));
    assert.ok(res.variableMap.has("temperature_mean"));
    assert.ok(res.variableMap.has("temperature_mean_state"));
  });

  it("creates a default DAEBuilder when none is provided and lowers 02-uniform-grid/grid.vtk", () => {
    const grid = fs.readFileSync(path.join(EXAMPLES_DIR, "02-uniform-grid", "grid.vtk"), "utf-8");
    const res = lowerVtkToDae(grid);

    assert.ok(res.dae.getVarCount() > 0);
    assert.ok(res.variableMap.has("dim_x"));
    assert.ok(res.variableMap.has("dim_y"));
    assert.ok(res.variableMap.has("dim_z"));
    assert.ok(res.variableMap.has("pressure_mean"));
    assert.ok(res.equationCount >= 3);
  });
});
