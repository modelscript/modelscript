// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerBlifToDae } from "../src/dae/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/blif — DAE Arena Lowering", () => {
  it("lowers Example 1 (full_adder.blif) signals and .names SOP equations into DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-full-adder", "full_adder.blif"), "utf8");
    const builder = new DAEBuilder();
    const res = lowerBlifToDae(src, builder);

    assert.strictEqual(res.dae, builder);
    assert.strictEqual(res.dae.getVarCount(), 5);
    assert.strictEqual(res.equationCount, 2);
    assert.strictEqual(res.dae.getEqCount(), 2);

    assert.ok(res.variableMap.has("a"));
    assert.ok(res.variableMap.has("b"));
    assert.ok(res.variableMap.has("cin"));
    assert.ok(res.variableMap.has("sum"));
    assert.ok(res.variableMap.has("cout"));
  });

  it("lowers Example 2 (toggle.blif) latch state, initial condition, and feedback gate with default DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-toggle-latch", "toggle.blif"), "utf8");
    const res = lowerBlifToDae(src);

    assert.ok(res.dae.getVarCount() >= 4);
    assert.strictEqual(res.stateVarIndices.length, 1);
    assert.strictEqual(res.equationCount, 3);
    assert.strictEqual(res.dae.getEqCount(), 3);

    assert.ok(res.variableMap.has("clk"));
    assert.ok(res.variableMap.has("en"));
    assert.ok(res.variableMap.has("q"));
    assert.ok(res.variableMap.has("d"));
  });

  it("tracks constant 0-input .names gates as parameters", () => {
    const src = `
      .model const_gate
      .outputs vcc
      .names vcc
      1
      .end
    `;
    const res = lowerBlifToDae(src);
    assert.strictEqual(res.dae.getVarCount(), 1);
    assert.strictEqual(res.parameterIndices.length, 1);
    assert.strictEqual(res.equationCount, 1);
  });
});
