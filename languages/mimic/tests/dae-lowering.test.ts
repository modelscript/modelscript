// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerMimicToDae, parseMimic } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/mimic — Direct DAEBuilder Arena Lowering", () => {
  it("lowers 01-van-der-pol/vanderpol.mim into DAEBuilder with CON/PAR and INT states", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-van-der-pol", "vanderpol.mim"), "utf8");
    const prog = parseMimic(src, "vanderpol.mim");
    const dae = new DAEBuilder(undefined, prog.title);
    const res = lowerMimicToDae(prog, dae);

    assert.equal(res.stateVarIndices.length, 2, "Expected 2 integrator states (X, Y)");
    assert.equal(res.parameterIndices.length, 3, "Expected 3 CON/PAR entries (MU, X0, Y0)");
    assert.equal(res.equationCount, 8, "Expected 8 DAE equations");
    assert.ok(dae.getVarCount() >= 11);
    assert.equal(dae.getEqCount(), 8);
    assert.ok(res.variableMap.has("MU"));
    assert.ok(res.variableMap.has("X"));
    assert.ok(res.variableMap.has("Y"));
  });

  it("lowers 02-damped-spring/spring.mimic directly from text using default DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-damped-spring", "spring.mimic"), "utf8");
    const res = lowerMimicToDae(src);

    assert.equal(res.stateVarIndices.length, 2, "Expected 2 integrator states (V, X)");
    assert.equal(res.parameterIndices.length, 5, "Expected 5 CON/PAR entries (M, K, C, X0, V0)");
    assert.equal(res.equationCount, 3, "Expected 3 equations (XDD, der(V), der(X))");
    assert.ok(res.dae.getVarCount() >= 8);
    assert.equal(res.dae.getEqCount(), 3);
    assert.ok(res.variableMap.has("XDD"));
    assert.ok(res.variableMap.has("V"));
    assert.ok(res.variableMap.has("X"));
  });
});
