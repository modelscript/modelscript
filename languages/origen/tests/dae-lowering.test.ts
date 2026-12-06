// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerOrigenToDae, parseOrigen } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/origen — Direct DAEBuilder Arena Lowering", () => {
  it("lowers 01-u235-burnup/u235.ori nuclide concentrations and Bateman ODEs into DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-u235-burnup", "u235.ori"), "utf8");
    const prog = parseOrigen(src, "u235.ori");
    const dae = new DAEBuilder(undefined, prog.title);
    const res = lowerOrigenToDae(prog, dae);

    assert.equal(res.stateVarIndices.length, 2, "Expected 2 nuclide state variables (N_922350, N_922380)");
    assert.equal(
      res.parameterIndices.length,
      5,
      "Expected 5 parameters (IRP_TIME_1, IRP_POWER_1, DEC_TIME_1, LAMBDA_922350, LAMBDA_922380)",
    );
    assert.equal(res.equationCount, 2, "Expected 2 Bateman decay equations");
    assert.equal(dae.getVarCount(), 7);
    assert.equal(dae.getEqCount(), 2);
    assert.ok(res.variableMap.has("N_922350"));
    assert.ok(res.variableMap.has("N_922380"));
    assert.ok(res.variableMap.has("LAMBDA_922350"));
    assert.ok(res.variableMap.has("LAMBDA_922380"));
    assert.ok(res.variableMap.has("IRP_TIME_1"));
    assert.ok(res.variableMap.has("DEC_TIME_1"));
  });

  it("lowers 02-co60-decay/co60.o2 directly from text using default DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-co60-decay", "co60.o2"), "utf8");
    const res = lowerOrigenToDae(src);

    assert.equal(res.stateVarIndices.length, 1, "Expected 1 nuclide state variable (N_270600)");
    assert.equal(res.parameterIndices.length, 2, "Expected 2 parameters (DEC_TIME_1, LAMBDA_270600)");
    assert.equal(res.equationCount, 1, "Expected 1 Bateman decay ODE der(N_270600) = -lambda * N_270600");
    assert.equal(res.dae.getVarCount(), 3);
    assert.equal(res.dae.getEqCount(), 1);
    assert.ok(res.variableMap.has("N_270600"));
    assert.ok(res.variableMap.has("LAMBDA_270600"));
    assert.ok(res.variableMap.has("DEC_TIME_1"));
  });
});
