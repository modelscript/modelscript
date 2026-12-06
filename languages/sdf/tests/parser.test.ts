// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSdf } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/sdf — Parser", () => {
  it("parses 01-alu-timing/alu.sdf header, cell, and IOPATH delay triples", () => {
    const aluSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-alu-timing", "alu.sdf"), "utf8");
    const prog = parseSdf(aluSource, "alu.sdf");

    assert.strictEqual(prog.parseDiagnostics.length, 0);
    assert.strictEqual(prog.header.sdfVersion, "3.0");
    assert.strictEqual(prog.header.design, "alu_core");
    assert.strictEqual(prog.header.timescale?.raw, "1ns");
    assert.ok(Math.abs((prog.header.timescale?.secondsPerUnit ?? 0) - 1e-9) < 1e-18);

    assert.strictEqual(prog.cells.length, 1);
    const cell = prog.cells[0]!;
    assert.strictEqual(cell.cellType, "NAND2X1");
    assert.strictEqual(cell.instance, "u_nand0");
    assert.strictEqual(cell.delays.length, 1);
    assert.strictEqual(cell.delays[0]!.mode, "ABSOLUTE");
    assert.strictEqual(cell.delays[0]!.specs.length, 2);

    const pathA = cell.delays[0]!.specs[0]!;
    assert.strictEqual(pathA.kind, "IOPATH");
    if (pathA.kind === "IOPATH") {
      assert.strictEqual(pathA.inputPort.name, "A");
      assert.strictEqual(pathA.outputPort.name, "Y");
      assert.strictEqual(pathA.delays.length, 2);
      assert.strictEqual(pathA.delays[0]!.min, 0.12);
      assert.strictEqual(pathA.delays[0]!.typ, 0.15);
      assert.strictEqual(pathA.delays[0]!.max, 0.19);
    }
  });

  it("parses 02-dff-setup-hold/dff.sdf3 with TIMINGCHECK SETUP and HOLD", () => {
    const dffSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dff-setup-hold", "dff.sdf3"), "utf8");
    const prog = parseSdf(dffSource, "dff.sdf3");

    assert.strictEqual(prog.parseDiagnostics.length, 0);
    assert.strictEqual(prog.header.design, "regfile");
    assert.strictEqual(prog.header.timescale?.unit, "ps");
    assert.ok(Math.abs((prog.header.timescale?.secondsPerUnit ?? 0) - 1e-12) < 1e-21);

    assert.strictEqual(prog.cells.length, 1);
    const cell = prog.cells[0]!;
    assert.strictEqual(cell.cellType, "DFFPOSX1");
    assert.strictEqual(cell.instance, "u_reg0");
    assert.strictEqual(cell.timingChecks.length, 2);

    const setup = cell.timingChecks[0]!;
    assert.strictEqual(setup.kind, "SETUP");
    assert.strictEqual(setup.dataPort.name, "D");
    assert.strictEqual(setup.refPort?.edge, "posedge");
    assert.strictEqual(setup.refPort?.name, "CLK");
    assert.strictEqual(setup.limits[0]?.typ, 55);

    const hold = cell.timingChecks[1]!;
    assert.strictEqual(hold.kind, "HOLD");
    assert.strictEqual(hold.limits[0]?.typ, 20);
  });

  it("handles // line comments, /* ... */ block comments, and INTERCONNECT specs", () => {
    const src = `
      // Leading SDF comment
      (DELAYFILE
        (SDFVERSION "3.0")
        (DESIGN "top") /* inline block comment */
        (TIMESCALE 1ns)
        (CELL
          (CELLTYPE "TOP")
          (INSTANCE *)
          (DELAY
            (ABSOLUTE
              (INTERCONNECT u_a/Y u_b/A (0.05:0.08:0.12))
            )
          )
        )
      )
    `;
    const prog = parseSdf(src, "top.sdf");
    assert.strictEqual(prog.parseDiagnostics.length, 0);
    assert.strictEqual(prog.cells.length, 1);
    const spec = prog.cells[0]?.delays[0]?.specs[0];
    assert.strictEqual(spec?.kind, "INTERCONNECT");
    if (spec?.kind === "INTERCONNECT") {
      assert.strictEqual(spec.fromPort.name, "u_a/Y");
      assert.strictEqual(spec.toPort.name, "u_b/A");
      assert.strictEqual(spec.delays[0]?.typ, 0.08);
    }
  });
});
