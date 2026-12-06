// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GamessErrorCode, lintGamess } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gamess — Static Analysis & Lints", () => {
  it("produces zero diagnostics for both canonical GAMESS and MOPAC examples", () => {
    const water = fs.readFileSync(path.join(EXAMPLES_DIR, "01-water-rhf", "water.gms"), "utf-8");
    const methane = fs.readFileSync(path.join(EXAMPLES_DIR, "02-methane-pm3", "methane.mop"), "utf-8");

    const waterDiags = lintGamess(water);
    assert.equal(
      waterDiags.length,
      0,
      `Expected 0 diagnostics for water.gms, got: ${waterDiags.map((d) => d.message).join("; ")}`,
    );

    const methaneDiags = lintGamess(methane);
    assert.equal(
      methaneDiags.length,
      0,
      `Expected 0 diagnostics for methane.mop, got: ${methaneDiags.map((d) => d.message).join("; ")}`,
    );
  });

  it("detects unclosed namelist groups (GMS1002) and duplicate parameters (GMS2001)", () => {
    const deck = [
      " $CONTRL SCFTYP=RHF SCFTYP=UHF $END",
      " $SYSTEM TIMLIM=10",
      " $DATA",
      "Hydrogen",
      "C1",
      "H 1.0 0.0 0.0 0.0",
      "H 1.0 0.0 0.0 0.74",
      " $END",
    ].join("\n");
    const diags = lintGamess(deck);
    assert.ok(
      diags.some((d) => d.id === GamessErrorCode.DUPLICATE_PARAMETER.id),
      "Expected GMS2001",
    );
    assert.ok(
      diags.some((d) => d.id === GamessErrorCode.UNCLOSED_GROUP.id),
      "Expected GMS1002",
    );
  });

  it("detects unknown elements (GMS2002) and invalid electron multiplicity parity (GMS3001)", () => {
    const badElem = [
      " $CONTRL SCFTYP=RHF ICHARG=0 MULT=1 $END",
      " $DATA",
      "Unobtainium",
      "C1",
      "Xx 99.0 0.0 0.0 0.0",
      " $END",
    ].join("\n");
    const diagsElem = lintGamess(badElem);
    assert.ok(
      diagsElem.some((d) => d.id === GamessErrorCode.UNKNOWN_ELEMENT.id),
      "Expected GMS2002",
    );

    const badMult = [
      " $CONTRL SCFTYP=RHF ICHARG=0 MULT=1 $END",
      " $DATA",
      "Hydrogen Atom Singlet",
      "C1",
      "H 1.0 0.0 0.0 0.0",
      " $END",
    ].join("\n");
    const diagsMult = lintGamess(badMult);
    assert.ok(
      diagsMult.some((d) => d.id === GamessErrorCode.INVALID_ELECTRON_STATE.id),
      "Expected GMS3001",
    );
  });

  it("detects invalid Z-matrix connectivity (GMS3002) and missing MOPAC Hamiltonian (GMS4001)", () => {
    const badZmat = [
      "EF PRECISE",
      "Broken Z-matrix",
      "",
      "C   0.0000  1   0.0000  1   0.0000  1",
      "H   1.0900  1   0.0000  1   0.0000  1  5 0 0",
    ].join("\n");
    const diags = lintGamess(badZmat);
    assert.ok(
      diags.some((d) => d.id === GamessErrorCode.INVALID_ZMATRIX_REF.id),
      "Expected GMS3002",
    );
    assert.ok(
      diags.some((d) => d.id === GamessErrorCode.MISSING_METHOD_KEYWORD.id),
      "Expected GMS4001",
    );
  });
});
