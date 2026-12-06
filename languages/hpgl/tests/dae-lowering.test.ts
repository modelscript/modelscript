// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerHpglToDae, parseHpgl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/hpgl — Direct DAE Arena Lowering", () => {
  it("lowers 01-plotter-box/box.hpgl into DAEBuilder with pen travel, command count, and extents", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-plotter-box", "box.hpgl"), "utf-8");
    const program = parseHpgl(source, "box.hpgl");
    const builder = new DAEBuilder();
    const res = lowerHpglToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() > 0, "Expected non-zero DAE variable count");
    assert.ok(res.dae.getEqCount() >= 7, `Expected >= 7 DAE equations, got ${res.dae.getEqCount()}`);
    assert.equal(res.equationCount, 7);
    assert.equal(res.stateVarIndices.length, 1);
    assert.ok(res.parameterIndices.length >= 9);

    assert.ok(res.variableMap.has("command_count"));
    assert.ok(res.variableMap.has("pen_up_distance"));
    assert.ok(res.variableMap.has("pen_down_distance"));
    assert.ok(res.variableMap.has("total_travel_distance"));
    assert.ok(res.variableMap.has("pen_travel"));
    assert.ok(res.variableMap.has("x_min"));
    assert.ok(res.variableMap.has("x_max"));
    assert.ok(res.variableMap.has("y_min"));
    assert.ok(res.variableMap.has("y_max"));
    assert.ok(res.variableMap.has("x_extent"));
    assert.ok(res.variableMap.has("y_extent"));
    assert.ok(res.variableMap.has("bounding_area"));
    assert.ok(res.variableMap.has("pen_duty_cycle"));
  });

  it("creates a fresh DAEBuilder automatically when omitted and lowers 02-bode-grid/bode.plt", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-bode-grid", "bode.plt"), "utf-8");
    const res = lowerHpglToDae(source);

    assert.ok(res.dae.getVarCount() >= 15, "Expected scaling parameters and kinematic variables in DAEBuilder");
    assert.ok(res.equationCount >= 7);
    assert.ok(res.variableMap.has("sc_xmin"));
    assert.ok(res.variableMap.has("sc_xmax"));
    assert.ok(res.variableMap.has("sc_ymin"));
    assert.ok(res.variableMap.has("sc_ymax"));
  });
});
