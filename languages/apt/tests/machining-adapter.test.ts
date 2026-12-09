// SPDX-License-Identifier: AGPL-3.0-or-later

import { HeightfieldMillingEngine } from "@modelscript/cad";
import assert from "node:assert/strict";
import test from "node:test";
import { aptToMachiningProgram, parseAptProgram, solveAptToClData } from "../src/index.js";

test("aptToMachiningProgram: lowers string, AptProgram, and ClDataProgram with arcs and plunges", () => {
  const source = [
    "PARTNO BRACKET MILL",
    "UNITS / MM",
    "CUTTER / 10.0",
    "SPINDL / 6000, CLW",
    "FEDRAT / 600.0",
    "SETPT = POINT / -15, -15, 10",
    "P1 = POINT / 0, 0, 0",
    "P2 = POINT / 60, 0, 0",
    "P3 = POINT / 60, 40, 0",
    "P4 = POINT / 0, 40, 0",
    "L1 = LINE / P1, P2",
    "L2 = LINE / P2, P3",
    "L3 = LINE / P3, P4",
    "L4 = LINE / P4, P1",
    "C1 = CIRCLE / 50, 10, 0, 10",
    "PL1 = PLANE / 0, 0, 1, 0",
    "FROM / SETPT",
    "RAPID",
    "GOTO / -15, -15, 2",
    "GOTO / -15, -15, -5",
    "GO / TO, L1, TO, PL1, TO, L4",
    "GORGT / L1, TANTO, C1",
    "GOFWD / C1, TANTO, L2",
    "GOLFT / L2, PAST, L3",
    "GOLFT / L3, PAST, L4",
    "GOLFT / L4, PAST, L1",
    "FINI",
  ].join("\n");

  const fromStr = aptToMachiningProgram(source, { arcSubdivisionsPerQuadrant: 6 });
  const parsed = parseAptProgram(source);
  const fromAst = aptToMachiningProgram(parsed, { arcSubdivisionsPerQuadrant: 6 });
  const clData = solveAptToClData(parsed);
  const fromCl = aptToMachiningProgram(clData, { arcSubdivisionsPerQuadrant: 6 });

  assert.equal(fromStr.format, "apt");
  assert.equal(fromStr.name, "BRACKET MILL");
  assert.equal(fromStr.units, "mm");
  assert.equal(fromStr.tools[1]?.diameter, 10);
  assert.equal(fromAst.segments.length, fromStr.segments.length);
  assert.equal(fromCl.segments.length, fromStr.segments.length);

  // Verify RAPID, vertical plunge (dx=dy=0, dz<0), and cut segments (including discretized fillet arc)
  assert.ok(fromStr.segments.some((s) => s.kind === "rapid"));
  assert.ok(fromStr.segments.some((s) => s.kind === "plunge"));
  assert.ok(fromStr.segments.some((s) => s.kind === "cut"));

  const plungeSeg = fromStr.segments.find((s) => s.kind === "plunge");
  assert.ok(plungeSeg);
  assert.equal(plungeSeg.start[0], plungeSeg.end[0]);
  assert.equal(plungeSeg.start[1], plungeSeg.end[1]);
  assert.ok(plungeSeg.end[2] < plungeSeg.start[2]);

  // Fillet arc is 90 degrees -> 6 chords at 6 subdivisions per quadrant
  const arcLine = clData.records.find((r) => r.kind === "ARC_CCW" || r.kind === "ARC_CW")?.line;
  assert.ok(arcLine !== undefined);
  const arcChords = fromStr.segments.filter((s) => s.sourceLine === arcLine);
  assert.equal(arcChords.length, 6);
  assert.ok(arcChords.every((s) => s.kind === "cut"));

  // HeightfieldMillingEngine consumes the lowered APT program cleanly
  const engine = new HeightfieldMillingEngine(fromStr, { resolutionX: 64, resolutionY: 64 });
  const frame = engine.stepToProgress(1.0, 1.0);
  assert.ok(frame.removedVolumeRatio > 0);
});

test("aptToMachiningProgram: converts INCHES to mm and respects explicit stock and name", () => {
  const source = [
    "PARTNO INCH POCKET",
    "UNITS / INCHES",
    "CUTTER / 0.5",
    "SPINDL / 4500, CLW",
    "FEDRAT / 20.0",
    "FROM / 0, 0, 1",
    "RAPID",
    "GOTO / 0, 0, 0.1",
    "GOTO / 0, 0, -0.25",
    "GOTO / 2, 0, -0.25",
    "FINI",
  ].join("\n");

  const prog = aptToMachiningProgram(source);
  assert.equal(prog.units, "in");
  assert.ok(Math.abs(prog.tools[1]!.diameter - 12.7) < 1e-6);

  const rapid = prog.segments[0]!;
  assert.equal(rapid.kind, "rapid");
  assert.ok(Math.abs(rapid.start[2] - 25.4) < 1e-6);
  assert.ok(Math.abs(rapid.end[2] - 2.54) < 1e-6);

  const plunge = prog.segments[1]!;
  assert.equal(plunge.kind, "plunge");
  assert.ok(Math.abs(plunge.end[2] - -6.35) < 1e-6);
  assert.ok(Math.abs((plunge.feedRate ?? 0) - 508) < 1e-6);

  const cut = prog.segments[2]!;
  assert.equal(cut.kind, "cut");
  assert.ok(Math.abs(cut.end[0] - 50.8) < 1e-6);

  const customStock = {
    min: [-10, -10, -15] as [number, number, number],
    max: [60, 20, 0] as [number, number, number],
  };
  const overridden = aptToMachiningProgram(source, { stock: customStock, name: "CustomInch" });
  assert.equal(overridden.name, "CustomInch");
  assert.deepEqual(overridden.stock, customStock);
});
