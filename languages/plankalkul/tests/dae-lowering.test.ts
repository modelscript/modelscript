// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerPlankalkulToDae, parsePlankalkul } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/plankalkul — Direct DAE Arena Lowering", () => {
  it("lowers 01-max-of-two/max2.pk with guarded if-else equation into DAEBuilder", () => {
    const max2Source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-max-of-two", "max2.pk"), "utf-8");
    const program = parsePlankalkul(max2Source, "max2.pk");
    const builder = new DAEBuilder();
    const res = lowerPlankalkulToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() >= 3, "Expected V0, V1, and R0 in DAEBuilder");
    assert.equal(res.parameterIndices.length, 2, "Expected 2 Vorwert input parameters (V0, V1)");
    assert.equal(res.equationCount, 1, "Expected grouped guarded conditional equation for R0");
    assert.ok(res.variableMap.has("V0"));
    assert.ok(res.variableMap.has("V1"));
    assert.ok(res.variableMap.has("R0"));
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-factorial/fact.plk", () => {
    const factSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-factorial", "fact.plk"), "utf-8");
    const res = lowerPlankalkulToDae(factSource);

    assert.ok(res.dae.getVarCount() >= 4, "Expected V0, R0, Z0, Z1 in DAEBuilder");
    assert.ok(res.parameterIndices.length >= 1, "Expected V0 parameter");
    assert.ok(res.equationCount >= 3, `Expected >= 3 equations, got ${res.equationCount}`);
    assert.ok(res.variableMap.has("V0"));
    assert.ok(res.variableMap.has("Z0"));
    assert.ok(res.variableMap.has("Z1"));
    assert.ok(res.variableMap.has("R0"));
  });

  it("detects Euler ODE steps inside W loops and emits continuous state derivatives", () => {
    const odeSource = `P1 euler_decay(V0[:F], V1[:F], V2[:S1.16]) => R0[:F]
  1.0 => Z0
  W(V2) [ -0.5 * Z0 => Z1; Z0 + V1 * Z1 => Z0 ]
  Z0 => R0
Fin`;
    const res = lowerPlankalkulToDae(odeSource);

    assert.ok(res.stateVarIndices.length >= 1, "Expected Z0 lowered as continuous ODE state");
    assert.ok(res.equationCount >= 3, "Expected derivative, rate, and output equations");
    assert.ok(res.variableMap.has("Z0"));
    assert.ok(res.variableMap.has("Z1"));
    assert.ok(res.variableMap.has("R0"));
  });
});
