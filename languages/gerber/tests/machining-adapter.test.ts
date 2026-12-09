// SPDX-License-Identifier: AGPL-3.0-or-later

import { HeightfieldMillingEngine, type MachiningProgram } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gerberToMachiningProgram, parseGerber } from "../src/index.js";

describe("@modelscript/gerber — Isolation-Routing Machining Adapter", () => {
  it("lowers a metric Gerber source string with traces and pads into a MachiningProgram", () => {
    const src = [
      "G04 Metric PCB Trace and Pad*",
      "%FSLAX34Y34*%",
      "%MOMM*%",
      "%ADD10C,0.500*%",
      "%ADD11C,2.000*%",
      "%LPD*%",
      "G01*",
      "D10*",
      "X0Y0D02*",
      "X100000Y0D01*", // 10 mm trace
      "D11*",
      "X100000Y0D03*", // 2 mm circular pad at (10, 0)
      "M02*",
    ].join("\n");

    const machining = gerberToMachiningProgram(src);

    // Structural assignability to @modelscript/cad MachiningProgram
    const asCadProgram: MachiningProgram = machining;
    assert.equal(asCadProgram.format, "generic");
    assert.equal(asCadProgram.units, "mm");

    assert.equal(Object.keys(machining.tools).length, 2);
    assert.equal(machining.tools[10]?.type, "vbit");
    assert.ok(Math.abs((machining.tools[10]?.diameter ?? 0) - 0.5) < 1e-6);
    assert.equal(machining.tools[11]?.type, "vbit");
    assert.ok(Math.abs((machining.tools[11]?.diameter ?? 0) - 2.0) < 1e-6);

    // Trace (rapid + plunge + 1 cut + rapid = 4) + Pad (rapid + plunge + 8 cut chords + rapid = 11) = 15 segments
    assert.equal(machining.segments.length, 15);
    assert.deepEqual(
      machining.segments.slice(0, 4).map((s) => s.kind),
      ["rapid", "plunge", "cut", "rapid"],
    );
    assert.deepEqual(
      machining.segments.slice(4).map((s) => s.kind),
      ["rapid", "plunge", "cut", "cut", "cut", "cut", "cut", "cut", "cut", "cut", "rapid"],
    );

    // Trace coordinates and Z depths (safeZ=2.0, cutDepth=0.2)
    assert.deepEqual(machining.segments[0]?.end, [0, 0, 2.0]);
    assert.deepEqual(machining.segments[1]?.end, [0, 0, -0.2]);
    assert.deepEqual(machining.segments[2]?.end, [10, 0, -0.2]);
    assert.deepEqual(machining.segments[3]?.end, [10, 0, 2.0]);

    // Pad isolation ring: padRadius (1.0) + toolRadius (1.0) = 2.0 mm around (10, 0)
    const padRingRadius = 2.0;
    assert.ok(Math.abs((machining.segments[4]?.end[0] ?? 0) - (10 + padRingRadius)) < 1e-6);
    assert.ok(Math.abs((machining.segments[4]?.end[1] ?? 0) - 0) < 1e-6);
    assert.equal(machining.segments[4]?.end[2], 2.0);
    assert.equal(machining.segments[5]?.end[2], -0.2);

    // Every pad cut point lies at ringRadius from pad center (10, 0)
    for (let i = 6; i < 14; i++) {
      const seg = machining.segments[i]!;
      const dist = Math.hypot(seg.end[0] - 10, seg.end[1] - 0);
      assert.ok(Math.abs(dist - padRingRadius) < 1e-6, `Expected ring radius ${padRingRadius}, got ${dist}`);
      assert.equal(seg.end[2], -0.2);
    }

    // Toolpath continuity across all segments
    for (let i = 1; i < machining.segments.length; i++) {
      assert.deepEqual(machining.segments[i]?.start, machining.segments[i - 1]?.end);
    }

    // Stock slab: z = [-1.6, 0], XY padded by marginMm = 4
    assert.equal(machining.stock.min[2], -1.6);
    assert.equal(machining.stock.max[2], 0);
    assert.ok(machining.stock.min[0] <= -0.25 - 4 + 1e-6);
    assert.ok(machining.stock.max[0] >= 10 + padRingRadius + 1.0 + 4 - 1e-6);

    // Verify HeightfieldMillingEngine executes and carves material
    const engine = new HeightfieldMillingEngine(asCadProgram, { resolutionX: 48, resolutionY: 48 });
    const frame = engine.stepToProgress(1.0, 1.0);
    assert.ok(frame.removedVolumeRatio > 0, "Expected isolation cuts to remove copper/board material");
  });

  it("converts inch Gerber documents (%MOIN*%) to mm and tessellates circular arcs", () => {
    const src = [
      "%FSLAX24Y24*%",
      "%MOIN*%",
      "%ADD10C,0.020*%", // 0.020 in = 0.508 mm
      "%LPD*%",
      "G75*",
      "D10*",
      "G01*",
      "X0Y0D02*",
      "X10000Y0D01*", // 1.0 in = 25.4 mm
      "G03X10000Y10000I0J5000D01*", // 180 deg CCW arc, r = 0.5 in = 12.7 mm
      "M02*",
    ].join("\n");

    const doc = parseGerber(src, "inch-board.gbr");
    const machining = gerberToMachiningProgram(doc);

    assert.equal(machining.name, "inch-board.gbr");
    assert.equal(machining.units, "mm");
    assert.ok(Math.abs((machining.tools[10]?.diameter ?? 0) - 0.02 * 25.4) < 1e-6);

    // First trace ends at (25.4 mm, 0 mm)
    assert.ok(Math.abs((machining.segments[2]?.end[0] ?? 0) - 25.4) < 1e-6);
    assert.ok(Math.abs((machining.segments[2]?.end[1] ?? 0) - 0) < 1e-6);

    // Arc trace produces multiple cut chords ending at (25.4 mm, 25.4 mm)
    const arcCuts = machining.segments.filter((s) => s.opLabel?.startsWith("Arc"));
    assert.ok(arcCuts.length >= 8, `Expected multi-chord arc tessellation, got ${arcCuts.length}`);
    const lastArcCut = arcCuts[arcCuts.length - 1]!;
    assert.ok(Math.abs(lastArcCut.end[0] - 25.4) < 1e-6);
    assert.ok(Math.abs(lastArcCut.end[1] - 25.4) < 1e-6);
  });

  it("respects custom machining options and handles empty Gerber documents", () => {
    const emptyDoc = parseGerber("%FSLAX34Y34*%\n%MOMM*%\nM02*\n", "empty.gbr");
    const emptyRes = gerberToMachiningProgram(emptyDoc, {
      boardThicknessMm: 2.0,
      cutDepthMm: 0.35,
      safeZMm: 5.0,
      marginMm: 8,
      defaultToolDiameterMm: 0.25,
      name: "Custom Empty PCB",
    });

    assert.equal(emptyRes.name, "Custom Empty PCB");
    assert.equal(emptyRes.format, "generic");
    assert.equal(emptyRes.units, "mm");
    assert.equal(emptyRes.segments.length, 0);
    assert.equal(emptyRes.tools[1]?.type, "vbit");
    assert.equal(emptyRes.tools[1]?.diameter, 0.25);
    assert.equal(emptyRes.stock.min[2], -2.0);
    assert.equal(emptyRes.stock.max[2], 0);

    // Macro aperture with zero width falls back to defaultToolDiameterMm
    const macroSrc = [
      "%FSLAX34Y34*%",
      "%MOMM*%",
      "%AMCUSTOMPAD*1,1,0.5,0,0*%",
      "%ADD15CUSTOMPAD*%",
      "D15*",
      "G01*",
      "X0Y0D02*",
      "X50000Y0D01*",
      "M02*",
    ].join("\n");

    const macroRes = gerberToMachiningProgram(macroSrc, {
      boardThicknessMm: 1.2,
      cutDepthMm: 0.15,
      safeZMm: 3.5,
      marginMm: 6,
      defaultToolDiameterMm: 0.3,
    });

    assert.equal(macroRes.tools[15]?.type, "vbit");
    assert.equal(macroRes.tools[15]?.diameter, 0.3);
    assert.equal(macroRes.segments[0]?.end[2], 3.5);
    assert.equal(macroRes.segments[1]?.end[2], -0.15);
    assert.equal(macroRes.stock.min[2], -1.2);
    assert.equal(macroRes.stock.max[2], 0);
    assert.ok(Math.abs(macroRes.stock.min[0] - (-0.15 - 6)) < 1e-6);
    assert.ok(Math.abs(macroRes.stock.max[0] - (5 + 0.15 + 6)) < 1e-6);
  });
});
