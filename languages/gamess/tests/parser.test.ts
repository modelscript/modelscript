// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GamessErrorCode, parseGamess } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gamess — Cleanroom GAMESS & MOPAC Parser", () => {
  it("parses 01-water-rhf/water.gms with namelist groups, CNV 2 symmetry, and H2O stoichiometry", () => {
    const waterSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-water-rhf", "water.gms"), "utf-8");
    const program = parseGamess(waterSource, "water.gms");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.format, "gamess");
    assert.equal(program.title, "Water molecule");
    assert.equal(program.comments.length, 1);
    assert.equal(program.comments[0]?.text, "GAMESS Water RHF Input");

    assert.deepEqual(
      program.groups.map((g) => g.name),
      ["$CONTRL", "$SYSTEM", "$BASIS", "$DATA"],
    );
    assert.ok(program.groups.every((g) => g.closed));

    assert.equal(program.symmetry?.group, "CNV");
    assert.equal(program.symmetry?.order, 2);
    assert.equal(program.uniqueAtomCount, 2);
    assert.equal(program.effectiveAtomCount, 3);
    assert.equal(program.charge, 0);
    assert.equal(program.multiplicity, 1);
    assert.equal(program.electronCount, 10);
    assert.ok(Math.abs(program.molecularMass - 18.015) < 0.05);

    const scfType = program.params.find((p) => p.name === "SCFTYP");
    assert.equal(scfType?.rawValue, "RHF");
  });

  it("parses 02-methane-pm3/methane.mop with MOPAC keywords and Z-matrix geometry", () => {
    const methaneSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-methane-pm3", "methane.mop"), "utf-8");
    const program = parseGamess(methaneSource, "methane.mop");

    assert.equal(program.parseDiagnostics.length, 0, "Expected zero parse diagnostics");
    assert.equal(program.format, "mopac");
    assert.equal(program.title, "Methane Geometry Optimization");
    assert.deepEqual(
      program.mopacKeywords.map((k) => k.name),
      ["PM3", "EF", "PRECISE"],
    );

    assert.equal(program.atoms.length, 3);
    assert.equal(program.atoms[0]?.symbol, "C");
    assert.equal(program.atoms[0]?.coordKind, "zmatrix");
    assert.equal(program.atoms[1]?.symbol, "H");
    assert.deepEqual(program.atoms[1]?.connectivity, [1, 0, 0]);
    assert.equal(program.atoms[2]?.symbol, "H");
    assert.deepEqual(program.atoms[2]?.connectivity, [1, 2, 0]);
    assert.equal(program.electronCount, 8);
  });

  it("reports unclosed namelist group diagnostics", () => {
    const broken = " $CONTRL SCFTYP=RHF RUNTYP=ENERGY\n $DATA\nTest\nC1\nH 1.0 0.0 0.0 0.0\n $END\n";
    const program = parseGamess(broken, "unclosed.gms");
    assert.ok(program.parseDiagnostics.some((d) => d.id === GamessErrorCode.UNCLOSED_GROUP.id));
  });
});
