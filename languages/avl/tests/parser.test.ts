// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAvl } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/avl — Cleanroom Parser", () => {
  it("parses 01-rectangular-wing/wing.avl header, surface, symmetry, sections, and NACA airfoil", () => {
    const wingPath = path.join(EXAMPLES_DIR, "01-rectangular-wing", "wing.avl");
    const text = fs.readFileSync(wingPath, "utf8");
    const prog = parseAvl(text, wingPath);

    assert.equal(prog.kind, "avl");
    assert.equal(prog.title, "Rectangular Wing");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.header.mach, 0.15);
    assert.equal(prog.header.sRef, 12.0);
    assert.equal(prog.header.cRef, 1.5);
    assert.equal(prog.header.bRef, 8.0);
    assert.equal(prog.header.xRef, 0.375);

    assert.equal(prog.surfaces.length, 1);
    const wing = prog.surfaces[0];
    assert.ok(wing);
    assert.equal(wing.name, "Main Wing");
    assert.equal(wing.nChordwise, 8);
    assert.equal(wing.cSpace, 1.0);
    assert.equal(wing.nSpanwise, 12);
    assert.equal(wing.sSpace, -2.0);
    assert.equal(wing.yDuplicate, 0.0);
    assert.equal(wing.sections.length, 2);

    const rootSec = wing.sections[0];
    const tipSec = wing.sections[1];
    assert.ok(rootSec && tipSec);
    assert.equal(rootSec.chord, 1.5);
    assert.equal(rootSec.airfoil?.kind, "NACA");
    assert.equal(rootSec.airfoil?.value, "2412");
    assert.equal(tipSec.yLe, 4.0);
    assert.equal(tipSec.airfoil?.value, "2412");
  });

  it("parses 02-naca0012-airfoil/naca0012.airfoil coordinate contour", () => {
    const airfoilPath = path.join(EXAMPLES_DIR, "02-naca0012-airfoil", "naca0012.airfoil");
    const text = fs.readFileSync(airfoilPath, "utf8");
    const prog = parseAvl(text, airfoilPath);

    assert.equal(prog.kind, "airfoil");
    assert.equal(prog.title, "NACA 0012 Symmetric Airfoil");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.airfoilPoints.length, 7);
    assert.equal(prog.airfoilPoints[0]?.x, 1.0);
    assert.equal(prog.airfoilPoints[3]?.x, 0.0);
    assert.equal(prog.airfoilPoints[3]?.y, 0.0);
  });

  it("parses CONTROL, CDCL, AFILE, and ! / # comments in AVL decks", () => {
    const sample = `! Leading comment
Glider Wing  # inline comment
0.08         ! Mach
0 0 0.0      ! IYsym IZsym Zsym
10.0 1.0 10.0 ! Sref Cref Bref
0.25 0.0 0.0  ! Xref Yref Zref
SURFACE
Wing
10 1.0
YDUPLICATE
0.0
SECTION
0.0 0.0 0.0 1.2 2.0
AFILE
clarky.dat
CDCL
-0.5 0.02 0.2 0.006 1.2 0.03
CONTROL
aileron 1.0 0.75 0.0 1.0 0.0 -1.0
SECTION
0.0 5.0 0.0 0.8 0.0
NACA
2412
`;
    const prog = parseAvl(sample, "glider.avl");
    assert.equal(prog.parseDiagnostics.length, 0);
    const wing = prog.surfaces[0];
    assert.ok(wing);
    const sec1 = wing.sections[0];
    assert.ok(sec1);
    assert.equal(sec1.airfoil?.kind, "AFILE");
    assert.equal(sec1.airfoil?.value, "clarky.dat");
    assert.ok(sec1.cdcl);
    assert.equal(sec1.cdcl?.cd2, 0.006);
    assert.equal(sec1.controls.length, 1);
    assert.equal(sec1.controls[0]?.name, "aileron");
    assert.equal(sec1.controls[0]?.xHinge, 0.75);
  });

  it("parses .mass and .run companion files", () => {
    const massText = `Lunit = 1.0 m
Munit = 1.0 kg
Tunit = 1.0 s
15.0 0.4 0.0 0.0 2.5 1.8 4.1
`;
    const massProg = parseAvl(massText, "aircraft.mass");
    assert.equal(massProg.kind, "mass");
    assert.equal(massProg.parseDiagnostics.length, 0);
    assert.equal(massProg.massItems.length, 1);
    assert.equal(massProg.massItems[0]?.mass, 15.0);

    const runText = `Run case 1: Cruise Trim
alpha -> CL = 0.45
Mach = 0.15
CD0 = 0.018
`;
    const runProg = parseAvl(runText, "cruise.run");
    assert.equal(runProg.kind, "run");
    assert.equal(runProg.parseDiagnostics.length, 0);
    assert.equal(runProg.runCases.length, 1);
    assert.equal(runProg.runCases[0]?.params.length, 3);
  });
});
