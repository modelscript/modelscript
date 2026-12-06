// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerGasp4ToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gasp4 — Direct DAEBuilder Arena Lowering", () => {
  it("lowers 01-soaking-pit into DAEBuilder with SS_1 state, TA/KHEAT parameters, and der(SS_1) equation", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const dae = new DAEBuilder(undefined, "SOAKING_PIT");
    const res = lowerGasp4ToDae(src, dae);

    assert.equal(res.dae, dae);
    assert.equal(res.stateVarIndices.length, 1);
    assert.equal(res.parameterIndices.length, 2);
    assert.equal(res.equationCount, 1);
    assert.ok(res.variableMap.has("SS_1"));
    assert.ok(res.variableMap.has("TA"));
    assert.ok(res.variableMap.has("KHEAT"));
    assert.ok(dae.getVarCount() >= 3);
    assert.equal(dae.getEqCount(), 1);
  });

  it("creates a default DAEBuilder when omitted and lowers 02-tanker-fleet", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-tanker-fleet", "tanker.g4"), "utf8");
    const res = lowerGasp4ToDae(src);

    assert.ok(res.dae.getVarCount() >= 3);
    assert.ok(res.dae.getEqCount() >= 1);
    assert.equal(res.stateVarIndices.length, 1);
    assert.equal(res.parameterIndices.length, 2);
    assert.ok(res.variableMap.has("SS_1"));
    assert.ok(res.variableMap.has("QIN"));
    assert.ok(res.variableMap.has("QOUT"));
  });
});
