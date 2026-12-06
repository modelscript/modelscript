// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerPds3ToDae, parsePds3 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/pds3 — Direct DAE Arena Lowering", () => {
  it("lowers 01-viking-image/viking.lbl into a supplied DAEBuilder instance", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-viking-image", "viking.lbl"), "utf-8");
    const program = parsePds3(src, "viking.lbl");
    const builder = new DAEBuilder();
    const res = lowerPds3ToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() >= 6, `Expected >= 6 variables, got ${res.dae.getVarCount()}`);
    assert.ok(res.equationCount >= 6, `Expected >= 6 equations, got ${res.equationCount}`);
    assert.ok(res.parameterIndices.length >= 6);
    assert.ok(res.variableMap.has("RECORD_BYTES"));
    assert.ok(res.variableMap.has("SLANT_DISTANCE"));
    assert.ok(res.variableMap.has("EXPOSURE_DURATION"));
    assert.ok(res.variableMap.has("IMAGE.LINES"));
    assert.ok(res.variableMap.has("IMAGE.LINE_SAMPLES"));
    assert.ok(res.variableMap.has("IMAGE.SAMPLE_BITS"));
    assert.ok(res.variableMap.has("IMAGE.TOTAL_PIXELS"));
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-mgs-mola/mola.odl", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-mgs-mola", "mola.odl"), "utf-8");
    const res = lowerPds3ToDae(src);

    assert.ok(res.dae.getVarCount() >= 3);
    assert.equal(res.equationCount, 3);
    assert.ok(res.variableMap.has("SPACECRAFT_ALTITUDE"));
    assert.ok(res.variableMap.has("CALIBRATION.LASER_WAVELENGTH"));
    assert.ok(res.variableMap.has("CALIBRATION.PULSE_RATE"));
  });

  it("lowers differential <VAR>/<VAR>_RATE pairs using der(...) and boolean flags", () => {
    const telemetry = `PDS_VERSION_ID = PDS3
SLANT_DISTANCE = 1850.5 <KM>
SLANT_DISTANCE_RATE = -1.25 <KM/S>
CALIBRATED_FLAG = TRUE
END
`;
    const res = lowerPds3ToDae(telemetry);
    assert.equal(res.stateVarIndices.length, 1);
    assert.ok(res.variableMap.has("SLANT_DISTANCE"));
    assert.ok(res.variableMap.has("SLANT_DISTANCE_RATE"));
    assert.ok(res.variableMap.has("CALIBRATED_FLAG"));
    assert.equal(res.equationCount, 3);
  });
});
