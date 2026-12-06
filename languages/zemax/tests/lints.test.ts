// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintZemax } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/zemax — Semantic & Structural Linter", () => {
  it("reports zero diagnostics on valid Zemax singlet and CODE V doublet examples", () => {
    const singletText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-biconvex-singlet", "singlet.zmx"), "utf8");
    const doubletText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-codev-doublet", "doublet.seq"), "utf8");

    assert.deepEqual(lintZemax(singletText), []);
    assert.deepEqual(lintZemax(doubletText), []);
  });

  it("flags duplicate surface, invalid aperture, invalid wavelength, and bad numeric data", () => {
    const invalidPrescription = `VERS 190513
NAME Broken Optical System
ENPD -10.0
WAVM 1 -0.587 1.0
CURV 0.01
SURF 1
  CURV not_a_number
  DIAM -5.0
  GLAS EXOTIC_UNKNOWN_99
SURF 1
  CURV 0.02
`;
    const diags = lintZemax(invalidPrescription);
    const ids = new Set(diags.map((d) => d.id));

    assert.ok(ids.has("ZMX2002"), "Expected ZMX2002 surface attribute out of context");
    assert.ok(ids.has("ZMX3001"), "Expected ZMX3001 invalid aperture");
    assert.ok(ids.has("ZMX3002"), "Expected ZMX3002 invalid wavelength");
    assert.ok(ids.has("ZMX1002"), "Expected ZMX1002 invalid numeric curvature");
    assert.ok(ids.has("ZMX3003"), "Expected ZMX3003 negative semi-diameter");
    assert.ok(ids.has("ZMX2001"), "Expected ZMX2001 duplicate surface index");
    assert.ok(ids.has("ZMX4002"), "Expected ZMX4002 unknown glass warning");
  });

  it("flags missing surfaces (ZMX3004) and missing aperture warning (ZMX4001)", () => {
    const noSurfaces = `NAME Empty Lens\nENPD 10.0\n`;
    const diagsNoSurf = lintZemax(noSurfaces);
    assert.ok(diagsNoSurf.some((d) => d.id === "ZMX3004"));

    const noAperture = `SURF 1\nCURV 0.01\nGLAS N-BK7\n`;
    const diagsNoAp = lintZemax(noAperture);
    assert.ok(diagsNoAp.some((d) => d.id === "ZMX4001"));
  });
});
