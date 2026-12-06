// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerScpiToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/scpi — DAE Arena Lowering", () => {
  it("lowers 01-dmm-sweep/sweep.scpi into DAEBuilder with setpoints, power limit, and settling state", () => {
    const sweep = fs.readFileSync(path.join(EXAMPLES_DIR, "01-dmm-sweep", "sweep.scpi"), "utf8");
    const dae = new DAEBuilder();
    const res = lowerScpiToDae(sweep, dae);

    assert.equal(res.dae, dae);
    assert.ok(dae.getVarCount() > 0, "Expected variables populated in DAEBuilder");
    assert.ok(res.equationCount > 0, "Expected lowered equations");
    assert.equal(dae.getEqCount(), res.equationCount);
    assert.ok(res.parameterIndices.length >= 4);
    assert.ok(res.stateVarIndices.length >= 1, "Expected v_output settling differential state");
    assert.ok(res.variableMap.has("source_voltage"));
    assert.ok(res.variableMap.has("source_current_limit"));
    assert.ok(res.variableMap.has("p_limit"));
    assert.ok(res.variableMap.has("command_count"));
  });

  it("lowers 02-scope-capture/scope.gpib with default DAEBuilder creation", () => {
    const scope = fs.readFileSync(path.join(EXAMPLES_DIR, "02-scope-capture", "scope.gpib"), "utf8");
    const res = lowerScpiToDae(scope);

    assert.ok(res.dae.getVarCount() > 0);
    assert.equal(res.dae.getEqCount(), res.equationCount);
    assert.ok(res.variableMap.has("timebase_scale"));
    assert.ok(res.variableMap.has("channel1_scale"));
    assert.ok(res.variableMap.has("trigger_edge_level"));
    assert.ok(res.variableMap.has("capture_window_s"));
    assert.ok(res.stateVarIndices.length >= 1);
  });
});
