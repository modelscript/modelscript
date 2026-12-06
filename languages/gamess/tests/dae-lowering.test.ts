// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerGamessToDae, parseGamess } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gamess — Direct DAE Arena Lowering", () => {
  it("lowers 01-water-rhf/water.gms into an explicit DAEBuilder", () => {
    const waterSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-water-rhf", "water.gms"), "utf-8");
    const program = parseGamess(waterSource, "water.gms");
    const builder = new DAEBuilder();
    const res = lowerGamessToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() >= 12, `Expected >= 12 DAE variables, got ${res.dae.getVarCount()}`);
    assert.ok(res.equationCount >= 5, `Expected >= 5 DAE equations, got ${res.equationCount}`);
    assert.ok(res.stateVarIndices.length >= 2, "Expected SCF and geometry relaxation state variables");
    assert.ok(res.parameterIndices.length >= 8, "Expected stoichiometric, basis, and atomic mass parameters");

    assert.ok(res.variableMap.has("atom_count"));
    assert.ok(res.variableMap.has("unique_atom_count"));
    assert.ok(res.variableMap.has("net_charge"));
    assert.ok(res.variableMap.has("multiplicity"));
    assert.ok(res.variableMap.has("electron_count"));
    assert.ok(res.variableMap.has("molecular_mass"));
    assert.ok(res.variableMap.has("scf_convergence_residual"));
    assert.ok(res.variableMap.has("timlim"));
    assert.ok(res.variableMap.has("memory"));
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-methane-pm3/methane.mop", () => {
    const methaneSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-methane-pm3", "methane.mop"), "utf-8");
    const res = lowerGamessToDae(methaneSource);

    assert.ok(res.dae.getVarCount() >= 10, "Expected lowered variables in fresh DAEBuilder");
    assert.ok(res.equationCount >= 5, "Expected algebraic and differential equations in DAEBuilder");
    assert.ok(res.variableMap.has("atom_count"));
    assert.ok(res.variableMap.has("electron_count"));
    assert.ok(res.variableMap.has("molecular_mass"));
    assert.ok(res.variableMap.has("mass_c_1"));
    assert.ok(res.variableMap.has("mass_h_2"));
  });
});
