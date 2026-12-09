// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { hpglToMachiningProgram, parseHpgl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/hpgl — Machining Adapter", () => {
  it("converts 01-plotter-box/box.hpgl to a MachiningProgram with vbit tools and plunge/cut/retract", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-plotter-box", "box.hpgl"), "utf-8");
    const program = parseHpgl(source, "box.hpgl");
    const machining = hpglToMachiningProgram(program);

    assert.equal(machining.name, "box");
    assert.equal(machining.format, "hpgl");
    assert.equal(machining.units, "mm");

    assert.deepEqual(Object.keys(machining.tools), ["1"]);
    assert.equal(machining.tools[1]?.type, "vbit");
    assert.equal(machining.tools[1]?.diameter, 1.2);

    // Segments:
    // PU0,0 -> rapid
    // PD1000,0..0,0 -> plunge + 4 cuts
    // PU500,500 -> rapid retract + rapid move
    // CI250 -> plunge + cut
    assert.deepEqual(
      machining.segments.map((s) => s.kind),
      ["rapid", "plunge", "cut", "cut", "cut", "cut", "rapid", "rapid", "plunge", "cut"],
    );

    // 1000 plotter units * 0.025 = 25 mm
    assert.deepEqual(machining.segments[1]?.start, [0, 0, 3]);
    assert.deepEqual(machining.segments[1]?.end, [0, 0, -1]);
    assert.deepEqual(machining.segments[2]?.start, [0, 0, -1]);
    assert.deepEqual(machining.segments[2]?.end, [25, 0, -1]);
    assert.deepEqual(machining.segments[3]?.end, [25, 25, -1]);
    assert.deepEqual(machining.segments[6]?.start, [0, 0, -1]);
    assert.deepEqual(machining.segments[6]?.end, [0, 0, 3]);
    assert.deepEqual(machining.segments[7]?.end, [12.5, 12.5, 3]);
    assert.deepEqual(machining.segments[8]?.end, [12.5, 12.5, -1]);

    // Toolpath continuity
    for (let i = 1; i < machining.segments.length; i++) {
      assert.deepEqual(machining.segments[i]?.start, machining.segments[i - 1]?.end);
    }

    // Stock slab: z in [-5, 0], XY padded around 0..25 mm
    assert.equal(machining.stock.min[2], -5);
    assert.equal(machining.stock.max[2], 0);
    assert.ok(machining.stock.min[0] < 0);
    assert.ok(machining.stock.max[0] > 25);
    assert.ok(machining.stock.min[1] < 0);
    assert.ok(machining.stock.max[1] > 25);
  });

  it("maps multiple pens to vbit tools and respects custom cutDepth, safeZ, scaleToMm, and marginMm", () => {
    const source = "IN;SP1;PU0,0;PD100,0;PU0,100;SP2;PD100,100;SP0;";
    const program = parseHpgl(source, "multipen.hpgl");
    const machining = hpglToMachiningProgram(program, {
      cutDepthMm: 4.0,
      safeZMm: 6.0,
      toolDiameterMm: 0.8,
      scaleToMm: 0.1,
      marginMm: 2,
    });

    assert.equal(machining.tools[1]?.type, "vbit");
    assert.equal(machining.tools[1]?.diameter, 0.8);
    assert.equal(machining.tools[2]?.type, "vbit");
    assert.equal(machining.tools[2]?.diameter, 0.8);

    // z slab: -Math.max(5, 4 + 3) = -7
    assert.equal(machining.stock.min[2], -7);
    assert.equal(machining.stock.max[2], 0);

    // Bounds: 0..100 * 0.1 = 0..10 mm, pad = 2 + 0.4 = 2.4
    assert.ok(Math.abs(machining.stock.min[0] - -2.4) < 1e-6);
    assert.ok(Math.abs(machining.stock.max[0] - 12.4) < 1e-6);

    const pen2Cut = machining.segments.find((s) => s.kind === "cut" && s.toolId === 2);
    assert.ok(pen2Cut);
    assert.deepEqual(pen2Cut.start, [0, 10, -4]);
    assert.deepEqual(pen2Cut.end, [10, 10, -4]);
  });

  it("handles empty HPGL programs with default vbit tool and stock", () => {
    const empty = parseHpgl("IN;", "empty.hpgl");
    const machining = hpglToMachiningProgram(empty);

    assert.equal(machining.segments.length, 0);
    assert.equal(machining.tools[1]?.type, "vbit");
    assert.equal(machining.stock.min[2], -5);
    assert.equal(machining.stock.max[2], 0);
  });
});
