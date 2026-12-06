// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseZemax } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/zemax — Cleanroom Parser", () => {
  it("parses 01-biconvex-singlet/singlet.zmx Zemax prescription", () => {
    const zmxPath = path.join(EXAMPLES_DIR, "01-biconvex-singlet", "singlet.zmx");
    const text = fs.readFileSync(zmxPath, "utf8");
    const prog = parseZemax(text, zmxPath);

    assert.equal(prog.format, "zemax");
    assert.equal(prog.version, "190513");
    assert.equal(prog.title, "Biconvex Singlet f=100mm");
    assert.equal(prog.unit, "MM X W UM");
    assert.equal(prog.enpd, 25.0);
    assert.equal(prog.parseDiagnostics.length, 0);

    assert.equal(prog.wavelengths.length, 1);
    assert.equal(prog.wavelengths[0]?.wavelengthUm, 0.58756);
    assert.equal(prog.wavelengths[0]?.weight, 1.0);

    assert.equal(prog.surfaces.length, 4);
    assert.equal(prog.surfaces[0]?.isInfiniteThickness, true);
    assert.equal(prog.surfaces[1]?.curvature, 0.01);
    assert.equal(prog.surfaces[1]?.thickness, 6.0);
    assert.equal(prog.surfaces[1]?.glass, "N-BK7");
    assert.equal(prog.surfaces[1]?.semiDiameter, 15.0);
    assert.equal(prog.surfaces[2]?.curvature, -0.01);
    assert.equal(prog.surfaces[2]?.thickness, 98.0);
    assert.equal(prog.surfaces[3]?.curvature, 0.0);
  });

  it("parses 02-codev-doublet/doublet.seq CODE V prescription", () => {
    const seqPath = path.join(EXAMPLES_DIR, "02-codev-doublet", "doublet.seq");
    const text = fs.readFileSync(seqPath, "utf8");
    const prog = parseZemax(text, seqPath);

    assert.equal(prog.format, "codev");
    assert.equal(prog.title, "Achromatic Doublet");
    assert.equal(prog.enpd, 20.0);
    assert.equal(prog.hasGo, true);
    assert.equal(prog.parseDiagnostics.length, 0);

    assert.equal(prog.wavelengths.length, 1);
    assert.ok(Math.abs((prog.wavelengths[0]?.wavelengthUm ?? 0) - 0.5876) < 1e-6);

    assert.equal(prog.surfaces.length, 3);
    assert.equal(prog.surfaces[0]?.radius, 50.0);
    assert.ok(Math.abs((prog.surfaces[0]?.curvature ?? 0) - 0.02) < 1e-9);
    assert.equal(prog.surfaces[0]?.thickness, 5.0);
    assert.equal(prog.surfaces[0]?.glass, "BK7_SCHOTT");
    assert.equal(prog.surfaces[1]?.radius, -40.0);
    assert.equal(prog.surfaces[1]?.glass, "SF2_SCHOTT");
    assert.equal(prog.surfaces[2]?.radius, -120.0);
    assert.equal(prog.surfaces[2]?.thickness, 95.0);
  });

  it("handles inline ! comments, CONI/STOP attributes, and extracts parameters & statements", () => {
    const sample = `! Parabolic Newtonian Primary
NAME Newtonian Paraboloid
ENPD 200.0 ! Aperture diameter
WAVM 1 0.55 1.0
SURF 1
  TYPE STANDARD
  CURV -0.0005 ! R = -2000 mm
  DISZ -1000.0
  GLAS MIRROR
  CONI -1.0
  STOP
`;
    const prog = parseZemax(sample, "mirror.zmx");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.surfaces.length, 1);
    const s1 = prog.surfaces[0];
    assert.ok(s1);
    assert.equal(s1.glass, "MIRROR");
    assert.equal(s1.conic, -1.0);
    assert.equal(s1.isStop, true);
    assert.ok(prog.statements.length >= 9);
    assert.ok(prog.parameters.some((p) => p.name === "ENPD" && p.value === 200.0));
  });
});
