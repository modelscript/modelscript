// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerExcellonToDae } from "../src/dae/index.js";
import { parseExcellon } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/excellon — Direct DAE Arena Lowering", () => {
  it("lowers 01-pcb-vias/vias.drl into DAEBuilder with tool diameters, hit counts, and bounding box", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-pcb-vias", "vias.drl"), "utf-8");
    const program = parseExcellon(source, "vias.drl");
    const builder = new DAEBuilder();
    const res = lowerExcellonToDae(program, builder);

    assert.equal(res.dae, builder);
    assert.ok(res.dae.getVarCount() > 0, "Expected non-zero DAE variable count");
    assert.ok(res.equationCount >= 6, `Expected >= 6 DAE equations, got ${res.equationCount}`);
    assert.ok(res.stateVarIndices.length >= 1, "Expected continuous spindle travel state variable");
    assert.ok(res.parameterIndices.length >= 6, "Expected unit, bounding-box, and tool parameters");
    assert.equal(res.hitCount, 3);
    assert.equal(res.slotCount, 0);
    assert.equal(res.toolCount, 2);

    assert.ok(res.variableMap.has("tool_T01_diameter_mm"));
    assert.ok(res.variableMap.has("tool_T02_diameter_mm"));
    assert.ok(res.variableMap.has("drill_hit_count"));
    assert.ok(res.variableMap.has("bbox_min_x_mm"));
    assert.ok(res.variableMap.has("bbox_max_x_mm"));
    assert.ok(res.variableMap.has("bbox_width_mm"));
    assert.ok(res.variableMap.has("bbox_height_mm"));
    assert.ok(res.variableMap.has("spindle_travel_mm"));
  });

  it("creates a fresh DAEBuilder when omitted and lowers 02-metric-slots/mount.xln", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-metric-slots", "mount.xln"), "utf-8");
    const res = lowerExcellonToDae(source);

    assert.ok(res.dae.getVarCount() > 0);
    assert.ok(res.equationCount > 0);
    assert.equal(res.hitCount, 1);
    assert.equal(res.slotCount, 1);
    assert.ok(res.variableMap.has("slot_count"));
    assert.ok(res.variableMap.has("total_removed_area_mm2"));
  });
});
