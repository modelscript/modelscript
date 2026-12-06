// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, Variability } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerAscendToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ascend — Direct DAE Arena Lowering", () => {
  it("lowers 01-flash-drum/flash.a4c into DAEBuilder with fixed parameters and 3 equations", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-flash-drum", "flash.a4c"), "utf8");
    const result = lowerAscendToDae(src);

    assert.ok(result.dae.getVarCount() >= 7);
    assert.equal(result.equationCount, 3);
    assert.equal(result.dae.getEqCount(), 3);
    assert.equal(result.parameterIndices.length, 3);
    assert.notEqual(result.dae.lookupVariable("F"), -1);
    assert.notEqual(result.dae.lookupVariable("y"), -1);
    assert.ok(result.variableMap.has("K"));
  });

  it("lowers 02-cstr-reactor/cstr.a4c into a supplied DAEBuilder with initial values", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-cstr-reactor", "cstr.a4c"), "utf8");
    const builder = new DAEBuilder();
    const result = lowerAscendToDae(src, builder);

    assert.equal(result.dae, builder);
    assert.equal(result.equationCount, 1);
    assert.equal(builder.getVarCount(), 5);
    const ca0Idx = builder.lookupVariable("Ca0");
    assert.notEqual(ca0Idx, -1);
    assert.equal(builder.getVarStartValue(ca0Idx), 2.0);
  });

  it("lowers differential der(x) equations and tracks stateVarIndices", () => {
    const odeSrc = `
MODEL decay;
  CONSTANT tau IS_A real := 5.0;
  x IS_A real;
  tau * der(x) = -x;
METHODS
  METHOD values;
    x := 1.0;
  END values;
END decay;
`;
    const result = lowerAscendToDae(odeSrc);
    assert.equal(result.equationCount, 1);
    assert.equal(result.stateVarIndices.length, 1);
    assert.equal(result.parameterIndices.length, 1);

    const tauIdx = result.variableMap.get("tau");
    assert.ok(tauIdx !== undefined);
    const dae = result.dae as DAEBuilder;
    assert.equal(dae.getVarVariability(tauIdx), Variability.Constant);
  });
});
