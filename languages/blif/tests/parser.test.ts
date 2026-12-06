// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseBlif } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/blif — Cleanroom Parser", () => {
  it("parses Example 1 (full_adder.blif) model, inputs, outputs, and PLA cubes", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-full-adder", "full_adder.blif"), "utf8");
    const program = parseBlif(src, "full_adder.blif");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.comments.length, 1);
    assert.strictEqual(program.models.length, 1);

    const model = program.models[0];
    assert.ok(model);
    assert.strictEqual(model.name, "full_adder");
    assert.strictEqual(model.hasEnd, true);
    assert.deepStrictEqual(
      model.inputs.map((s) => s.name),
      ["a", "b", "cin"],
    );
    assert.deepStrictEqual(
      model.outputs.map((s) => s.name),
      ["sum", "cout"],
    );
    assert.strictEqual(model.names.length, 2);

    const sumGate = model.names[0];
    assert.ok(sumGate);
    assert.deepStrictEqual(sumGate.inputs, ["a", "b", "cin"]);
    assert.strictEqual(sumGate.output, "sum");
    assert.strictEqual(sumGate.cubes.length, 4);
    assert.strictEqual(sumGate.cubes[0]?.inputs, "100");
    assert.strictEqual(sumGate.cubes[0]?.output, "1");

    const coutGate = model.names[1];
    assert.ok(coutGate);
    assert.strictEqual(coutGate.output, "cout");
    assert.strictEqual(coutGate.cubes.length, 3);
    assert.strictEqual(coutGate.cubes[0]?.inputs, "11-");
  });

  it("parses Example 2 (toggle.blif) sequential clock, latch, and next-state logic", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-toggle-latch", "toggle.blif"), "utf8");
    const program = parseBlif(src, "toggle.blif");

    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.models.length, 1);

    const model = program.models[0];
    assert.ok(model);
    assert.strictEqual(model.name, "toggle");
    assert.strictEqual(model.hasEnd, true);
    assert.deepStrictEqual(
      model.inputs.map((s) => s.name),
      ["clk", "en"],
    );
    assert.deepStrictEqual(
      model.outputs.map((s) => s.name),
      ["q"],
    );
    assert.deepStrictEqual(
      model.clocks.map((s) => s.name),
      ["clk"],
    );
    assert.strictEqual(model.latches.length, 1);

    const latch = model.latches[0];
    assert.ok(latch);
    assert.strictEqual(latch.input, "d");
    assert.strictEqual(latch.output, "q");
    assert.strictEqual(latch.latchType, "re");
    assert.strictEqual(latch.control, "clk");
    assert.strictEqual(latch.initValue, 0);

    assert.strictEqual(model.names.length, 1);
    assert.deepStrictEqual(model.names[0]?.inputs, ["q", "en"]);
    assert.strictEqual(model.names[0]?.output, "d");
    assert.strictEqual(model.names[0]?.cubes.length, 2);
  });

  it("parses multi-model hierarchical .subckt netlists and backslash line continuations", () => {
    const src = `
      .model top
      .inputs x y \\
        z
      .outputs out
      .subckt inv2 a=x y=n1
      .names n1 y z out
      11- 1
      .end

      .model inv2
      .inputs a
      .outputs y
      .names a y
      0 1
      .end
    `;
    const program = parseBlif(src, "hier.blif");
    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.models.length, 2);

    const top = program.models[0];
    assert.ok(top);
    assert.deepStrictEqual(
      top.inputs.map((s) => s.name),
      ["x", "y", "z"],
    );
    assert.strictEqual(top.subckts.length, 1);
    assert.strictEqual(top.subckts[0]?.modelName, "inv2");
    assert.deepStrictEqual(
      top.subckts[0]?.bindings.map((b) => `${b.formal}=${b.actual}`),
      ["a=x", "y=n1"],
    );
  });
});
