// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerTleToDae, parseTle } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/tle — Direct DAE Arena Lowering", () => {
  it("lowers 01-iss-zarya/iss.tle into DAEBuilder with two-body orbital states and Keplerian parameters", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-iss-zarya", "iss.tle"), "utf-8");
    const program = parseTle(source, "iss.tle");
    const builder = new DAEBuilder();
    const res = lowerTleToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() > 0, "Expected non-zero DAE variable count");
    assert.ok(res.equationCount >= 5, `Expected >= 5 two-body DAE equations, got ${res.equationCount}`);
    assert.equal(res.stateVarIndices.length, 4, "Expected 4 polar state variables (r, vr, theta, omega)");
    assert.ok(res.parameterIndices.length >= 14, "Expected orbital element parameters");

    for (const key of [
      "mu",
      "inclination",
      "raan",
      "eccentricity",
      "argPerigee",
      "meanAnomaly",
      "meanMotion",
      "r",
      "vr",
      "theta",
      "omega",
      "h",
    ]) {
      assert.ok(res.variableMap.has(key), `Expected variableMap to contain '${key}'`);
    }
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-noaa19/noaa19.3le", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-noaa19", "noaa19.3le"), "utf-8");
    const res = lowerTleToDae(source);

    assert.ok(res.dae.getVarCount() >= 20);
    assert.equal(res.equationCount, 5);
    assert.ok(res.variableMap.has("r"));
    assert.ok(res.variableMap.has("inclination"));
    assert.ok(res.variableMap.has("semiMajorAxis"));
  });
});
