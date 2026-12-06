// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerLefDefToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lef-def — DAE Arena Lowering", () => {
  it("lowers Example 1 (inv.lef) layer pitch/width and macro dimensions into DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-inv-cell", "inv.lef"), "utf8");
    const builder = new DAEBuilder();
    const res = lowerLefDefToDae(src, builder);

    assert.strictEqual(res.dae, builder);
    assert.ok(res.dae.getVarCount() >= 10);
    assert.strictEqual(res.equationCount, 3);
    assert.strictEqual(res.dae.getEqCount(), 3);
    assert.ok(res.parameterIndices.length >= 6);

    assert.ok(res.variableMap.has("UNITS_DB_MICRONS"));
    assert.ok(res.variableMap.has("LAYER_metal1_WIDTH"));
    assert.ok(res.variableMap.has("LAYER_metal1_PITCH"));
    assert.ok(res.variableMap.has("LAYER_metal1_MIN_SPACING"));
    assert.ok(res.variableMap.has("LAYER_metal1_TRACK_DENSITY"));
    assert.ok(res.variableMap.has("MACRO_INVX1_WIDTH"));
    assert.ok(res.variableMap.has("MACRO_INVX1_HEIGHT"));
    assert.ok(res.variableMap.has("MACRO_INVX1_AREA"));
    assert.ok(res.variableMap.has("MACRO_INVX1_PIN_A"));
    assert.ok(res.variableMap.has("MACRO_INVX1_PIN_Y"));
  });

  it("lowers Example 2 (chip.def) die area and component/net counts with default DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-top-floorplan", "chip.def"), "utf8");
    const res = lowerLefDefToDae(src);

    assert.ok(res.dae.getVarCount() >= 10);
    assert.strictEqual(res.equationCount, 4);
    assert.strictEqual(res.dae.getEqCount(), 4);
    assert.ok(res.parameterIndices.length >= 6);

    assert.ok(res.variableMap.has("DIE_WIDTH_DBU"));
    assert.ok(res.variableMap.has("DIE_HEIGHT_DBU"));
    assert.ok(res.variableMap.has("DIE_WIDTH_UM"));
    assert.ok(res.variableMap.has("DIE_HEIGHT_UM"));
    assert.ok(res.variableMap.has("DIE_AREA_UM2"));
    assert.ok(res.variableMap.has("COMPONENT_COUNT"));
    assert.ok(res.variableMap.has("NET_COUNT"));
    assert.ok(res.variableMap.has("TOTAL_NET_PIN_CONNECTIONS"));
    assert.ok(res.variableMap.has("AVG_NET_FANOUT"));
  });
});
