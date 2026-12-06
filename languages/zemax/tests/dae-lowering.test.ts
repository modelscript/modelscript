// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerZemaxToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/zemax — DAE Arena Lowering", () => {
  it("lowers Zemax biconvex singlet aperture, wavelength, surfaces, and focal length into DAEBuilder", () => {
    const singletText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-biconvex-singlet", "singlet.zmx"), "utf8");
    const dae = new DAEBuilder();
    const result = lowerZemaxToDae(singletText, dae);

    assert.equal(result.dae, dae);
    assert.ok(dae.getVarCount() > 0, "Expected variables populated in DAEBuilder");
    assert.ok(result.equationCount >= 6, "Expected surface power, ray-trace, and focal length equations");
    assert.ok(
      result.parameterIndices.length >= 6,
      "Expected aperture, wavelength, curvature, and thickness parameters",
    );
    assert.ok(result.stateVarIndices.length >= 4, "Expected total_power, focal_length, f_number, airy_radius");

    assert.ok(result.variableMap.has("ENPD"));
    assert.ok(result.variableMap.has("wavelength_um"));
    assert.ok(result.variableMap.has("S1_curv"));
    assert.ok(result.variableMap.has("S1_thick"));
    assert.ok(result.variableMap.has("S1_power"));
    assert.ok(result.variableMap.has("S2_curv"));
    assert.ok(result.variableMap.has("S2_power"));
    assert.ok(result.variableMap.has("total_power"));
    assert.ok(result.variableMap.has("focal_length"));
    assert.ok(result.variableMap.has("f_number"));
    assert.ok(result.variableMap.has("airy_radius"));
  });

  it("creates a DAEBuilder automatically when omitted and lowers CODE V achromatic doublet", () => {
    const doubletText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-codev-doublet", "doublet.seq"), "utf8");
    const result = lowerZemaxToDae(doubletText);

    assert.ok(result.dae.getVarCount() > 0);
    assert.ok(result.equationCount >= 8);
    assert.ok(result.variableMap.has("ENPD"));
    assert.ok(result.variableMap.has("S1_curv"));
    assert.ok(result.variableMap.has("S2_curv"));
    assert.ok(result.variableMap.has("S3_curv"));
    assert.ok(result.variableMap.has("focal_length"));
  });
});
