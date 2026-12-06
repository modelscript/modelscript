// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerAplToDae } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/apl — DAEBuilder Lowering", () => {
  it("lowers 01-mean-variance/stats.apl into a real DAEBuilder arena", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-mean-variance/stats.apl"), "utf-8");
    const builder = new DAEBuilder();
    const res = lowerAplToDae(src, builder);

    assert.equal(res.dae, builder);
    assert.ok(builder.getVarCount() >= 5, "Expected at least 5 variables in DAE arena");
    assert.ok(res.equationCount >= 5, "Expected at least 5 equations in DAE arena");
    assert.ok(res.parameterIndices.length >= 1, "Expected vector parameter X in parameterIndices");
    assert.ok(res.variableMap.has("X"));
    assert.ok(res.variableMap.has("N"));
    assert.ok(res.variableMap.has("MEAN"));
    assert.ok(res.variableMap.has("VAR"));
    assert.ok(res.variableMap.has("STD"));
  });

  it("lowers 02-euler-decay/decay.aplf with implicit DAEBuilder instantiation", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-euler-decay/decay.aplf"), "utf-8");
    const res = lowerAplToDae(src);

    assert.ok(res.dae.getVarCount() >= 4, "Expected LAMBDA, N0, DT, R variables");
    assert.equal(res.equationCount, 2, "Expected 2 lowered equations inside DECAY");
    assert.ok(res.variableMap.has("LAMBDA"));
    assert.ok(res.variableMap.has("N0"));
    assert.ok(res.variableMap.has("DT"));
    assert.ok(res.variableMap.has("R"));
  });

  it("lowers Euler state integration and derivative bindings into stateVarIndices", () => {
    const odeSrc = ["K ← 0.5", "DT ← 0.01", "Y ← 10.0", "Y ← Y + DT × (-K × Y)"].join("\n");

    const res = lowerAplToDae(odeSrc);
    assert.equal(res.stateVarIndices.length, 1, "Expected Y to be registered as a continuous state variable");
    assert.ok(res.equationCount >= 4);
  });
});
