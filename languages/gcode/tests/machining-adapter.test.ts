// SPDX-License-Identifier: AGPL-3.0-or-later

import { HeightfieldMillingEngine } from "@modelscript/cad";
import assert from "node:assert/strict";
import test from "node:test";
import { gcodeToMachiningProgram, parseGCode, simulateToolpath } from "../src/index.js";

test("gcodeToMachiningProgram: lowers string, GCodeProgram, and ToolpathSummary into MachiningProgram", () => {
  const source = [
    "O3001",
    "G21 G90 G17 G54",
    "T1 M06 (TOOL D=10 FLAT)",
    "S9000 M03",
    "G00 X0 Y0 Z5",
    "G01 Z-3 F250",
    "G01 X40 Y0 F600",
    "G03 X40 Y20 I0 J10",
    "G04 P1.0",
    "G81 X15 Y10 Z-8 R2 F200",
    "G80",
    "G00 Z10",
    "M30",
  ].join("\n");

  const fromStr = gcodeToMachiningProgram(source, { arcSubdivisionsPerQuarter: 4 });
  const fromProg = gcodeToMachiningProgram(parseGCode(source), { arcSubdivisionsPerQuarter: 4 });
  const fromSummary = gcodeToMachiningProgram(simulateToolpath(source), {
    defaultToolDiameterMm: 8,
    arcSubdivisionsPerQuarter: 4,
    name: "SummaryOverride",
  });

  assert.equal(fromStr.format, "gcode");
  assert.equal(fromStr.name, "O3001");
  assert.equal(fromStr.units, "mm");
  assert.equal(fromStr.tools[1]?.diameter, 10);
  assert.equal(fromStr.tools[1]?.type, "flat");
  assert.equal(fromProg.segments.length, fromStr.segments.length);

  // ToolpathSummary has no comment metadata so it falls back to defaultToolDiameterMm
  assert.equal(fromSummary.name, "SummaryOverride");
  assert.equal(fromSummary.tools[1]?.diameter, 8);
  assert.equal(fromSummary.segments.length, fromStr.segments.length);

  // Verify segment kinds: rapid, cut (linear + tessellated arc), plunge (G81 drill_plunge), retract -> rapid
  assert.ok(fromStr.segments.some((s) => s.kind === "rapid"));
  assert.ok(fromStr.segments.some((s) => s.kind === "cut"));
  assert.ok(fromStr.segments.some((s) => s.kind === "plunge"));

  // G03 semicircle (180 deg) with 4 subdivisions per 90 deg -> 8 chord segments
  const arcChords = fromStr.segments.filter((s) => s.sourceLine === 8);
  assert.equal(arcChords.length, 8);
  assert.ok(arcChords.every((s) => s.kind === "cut"));
  assert.ok(Math.abs(arcChords[0]!.start[0] - 40) < 1e-6);
  assert.ok(Math.abs(arcChords[0]!.start[1] - 0) < 1e-6);
  assert.ok(Math.abs(arcChords[7]!.end[0] - 40) < 1e-6);
  assert.ok(Math.abs(arcChords[7]!.end[1] - 20) < 1e-6);

  // G04 dwell at line 9 should be skipped
  assert.equal(fromStr.segments.filter((s) => s.sourceLine === 9).length, 0);

  // HeightfieldMillingEngine consumes the lowered program cleanly
  const engine = new HeightfieldMillingEngine(fromStr, { resolutionX: 64, resolutionY: 64 });
  const frame = engine.stepToProgress(1.0, 1.0);
  assert.ok(frame.removedVolumeRatio > 0);
});

test("gcodeToMachiningProgram: handles G18/G19 arcs, G20 inches conversion, and multi-tool hints", () => {
  const source = [
    "G20 G90 G18",
    "T2 M06 (TOOL T2 DIA=0.5 BALL)",
    "S6000 M03",
    "G00 X0 Y0 Z0.5",
    "G01 Z0 F20",
    "G02 X1.0 Z0 I0.5 K0",
    "G19",
    "G03 Y1.0 Z0 J0.5 K0",
    "M30",
  ].join("\n");

  const prog = gcodeToMachiningProgram(source, { arcSubdivisionsPerQuarter: 4 });
  assert.equal(prog.units, "in");
  assert.equal(prog.tools[2]?.diameter, 0.5);
  assert.equal(prog.tools[2]?.type, "ball");

  // Coordinates are converted to mm by simulateToolpath (1 in = 25.4 mm)
  const g18Chords = prog.segments.filter((s) => s.sourceLine === 6);
  assert.equal(g18Chords.length, 8);
  assert.ok(Math.abs(g18Chords[7]!.end[0] - 25.4) < 1e-4);
  // Midpoint of G18 CW arc (u=Z, v=X) from (0,0,0) to (25.4,0,0) passes through Z = -12.7 mm
  assert.ok(Math.abs(g18Chords[4]!.start[2] - -12.7) < 1e-4);

  const g19Chords = prog.segments.filter((s) => s.sourceLine === 8);
  assert.equal(g19Chords.length, 8);
  assert.ok(Math.abs(g19Chords[7]!.end[1] - 25.4) < 1e-4);
});

test("gcodeToMachiningProgram: provides fallback tool 1 and respects explicit stock", () => {
  const source = ["G21 G90", "G00 X0 Y0 Z5", "G01 Z-2 F300", "G01 X20 Y0 F500", "M30"].join("\n");
  const stock = { min: [-10, -10, -10] as [number, number, number], max: [30, 10, 0] as [number, number, number] };

  const prog = gcodeToMachiningProgram(source, { stock, defaultToolDiameterMm: 12 });
  assert.equal(prog.tools[1]?.diameter, 12);
  assert.deepEqual(prog.stock, stock);
  assert.equal(prog.segments.length, 3);
});
