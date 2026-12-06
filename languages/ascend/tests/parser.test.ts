// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseAscend } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ascend — Parser", () => {
  it("parses 01-flash-drum/flash.a4c with declarations, equations, and FIX statements", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-flash-drum", "flash.a4c"), "utf8");
    const prog = parseAscend(src, "flash.a4c");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.comments.length, 1);
    assert.equal(prog.models.length, 1);

    const model = prog.models[0];
    assert.ok(model);
    assert.equal(model.name, "flash_drum");
    assert.equal(model.declarations.length, 2);
    assert.deepEqual(model.declarations[0]?.names, ["F", "V", "L"]);
    assert.equal(model.declarations[0]?.typeName, "molar_rate");
    assert.deepEqual(model.declarations[1]?.names, ["z", "y", "x", "K"]);
    assert.equal(model.declarations[1]?.typeName, "factor");
    assert.equal(model.equations.length, 3);
    assert.equal(model.methods.length, 1);
    assert.equal(model.methods[0]?.name, "specify");
    assert.deepEqual([...model.fixedVars].sort(), ["F", "K", "z"]);
  });

  it("parses 02-cstr-reactor/cstr.a4c with initial value assignments", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-cstr-reactor", "cstr.a4c"), "utf8");
    const prog = parseAscend(src, "cstr.a4c");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.models.length, 1);

    const model = prog.models[0];
    assert.ok(model);
    assert.equal(model.name, "cstr");
    assert.equal(model.equations.length, 1);
    assert.equal(model.initialValues.get("Ca0"), 2.0);
    assert.equal(model.initialValues.get("Q"), 0.5);
    assert.equal(model.initialValues.get("V"), 10.0);
    assert.equal(model.initialValues.get("k"), 0.25);
  });

  it("parses REQUIRE, REFINES, ALIASES, CONSTANT, FREE, SOLVE, and differential equations", () => {
    const src = `
REQUIRE "atoms.a4l";
MODEL dynamic_tank REFINES base_tank;
  CONSTANT rho IS_A real := 1000.0;
  h, q_in, q_out, A IS_A real;
  level ALIASES h;
  mass_bal: A * der(h) = q_in - q_out;
METHODS
  METHOD specify;
    FIX A, q_in;
    FREE h;
    SOLVE;
  END specify;
END dynamic_tank;
`;
    const prog = parseAscend(src, "tank.a4c");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.requires.length, 1);
    assert.equal(prog.requires[0]?.path, "atoms.a4l");

    const model = prog.models[0];
    assert.ok(model);
    assert.equal(model.refines, "base_tank");
    assert.equal(model.equations[0]?.label, "mass_bal");
    assert.equal(model.equations[0]?.isDifferential, true);
    assert.deepEqual(model.equations[0]?.stateVars, ["h"]);
    assert.ok(model.fixedVars.has("A"));
    assert.ok(model.freeVars.has("h"));
  });
});
