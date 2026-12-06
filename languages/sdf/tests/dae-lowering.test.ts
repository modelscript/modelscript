// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerSdfToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/sdf — DAEBuilder Lowering", () => {
  it("lowers 01-alu-timing/alu.sdf cell/path typical delays into DAEBuilder", () => {
    const aluSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-alu-timing", "alu.sdf"), "utf8");
    const builder = new DAEBuilder(undefined, "AluTiming");
    const result = lowerSdfToDae(aluSource, builder);

    assert.strictEqual(result.dae, builder);
    assert.ok(builder.getVarCount() > 0, "Expected variables populated in DAEBuilder");
    assert.strictEqual(result.stateVarIndices.length, 2);
    assert.ok(result.parameterIndices.length >= 8);
    assert.strictEqual(result.equationCount, 3);
    assert.strictEqual(builder.getEqCount(), 3);

    assert.ok(result.variableMap.has("timescale_s"));
    assert.ok(result.variableMap.has("u_nand0_iopath_A_Y_typ_s"));
    assert.ok(result.variableMap.has("u_nand0_iopath_B_Y_typ_s"));
    assert.ok(result.variableMap.has("total_typ_delay_s"));
  });

  it("lowers 02-dff-setup-hold/dff.sdf3 with default DAEBuilder and timing checks", () => {
    const dffSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dff-setup-hold", "dff.sdf3"), "utf8");
    const result = lowerSdfToDae(dffSource);

    assert.ok(result.dae instanceof DAEBuilder);
    assert.ok(result.dae.getVarCount() > 0);
    assert.strictEqual(result.stateVarIndices.length, 1);
    // 1 IOPATH ODE + 2 equations per TIMINGCHECK (SETUP & HOLD) + 1 total_typ_delay_s = 6
    assert.strictEqual(result.equationCount, 6);
    assert.ok(result.variableMap.has("u_reg0_iopath_CLK_Q_typ_s"));
    assert.ok(result.variableMap.has("u_reg0_setup_D_0_limit_s"));
    assert.ok(result.variableMap.has("u_reg0_hold_D_1_limit_s"));
  });
});
