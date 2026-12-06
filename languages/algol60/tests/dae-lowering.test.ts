// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerAlgol60ToDae, parseAlgol60 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/algol60 — Direct DAE Arena Lowering", () => {
  it("lowers 01-euler-ode/euler.alg into DAEBuilder with differential state and parameters", () => {
    const eulerSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-euler-ode", "euler.alg"), "utf-8");
    const program = parseAlgol60(eulerSource, "euler.alg");
    const builder = new DAEBuilder();
    const res = lowerAlgol60ToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() > 0, "Expected non-zero DAE variable count");
    assert.ok(res.equationCount >= 2, `Expected >= 2 DAE equations, got ${res.equationCount}`);
    assert.ok(res.stateVarIndices.length >= 1, "Expected continuous Euler state variable y");
    assert.ok(res.parameterIndices.length >= 2, "Expected parameters dt and n");
    assert.ok(res.variableMap.has("y"));
    assert.ok(res.variableMap.has("dy"));
    assert.ok(res.variableMap.has("dt"));
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-newton-sqrt/newton.a60", () => {
    const newtonSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-newton-sqrt", "newton.a60"), "utf-8");
    const res = lowerAlgol60ToDae(newtonSource);

    assert.ok(res.dae.getVarCount() >= 3, "Expected sqrt_nr, x, and g variables in DAEBuilder");
    assert.ok(res.equationCount >= 2, "Expected procedure body equations lowered into DAEBuilder");
    assert.ok(res.variableMap.has("sqrt_nr"));
    assert.ok(res.variableMap.has("x"));
    assert.ok(res.variableMap.has("g"));
  });
});
