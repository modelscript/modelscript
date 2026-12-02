// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { GCODE_COOLANT_PROTOCOL, GCODE_SPINDLE_PROTOCOL, validateGCode, verifyGcodeFormal } from "../src/index.js";

test("G-code Formal Verifier: clean compliant CNC program verifies with 0 diagnostics", () => {
  const cleanProgram = [
    "%",
    "O1000 (COMPLIANT 3-AXIS PART)",
    "G21 G90 G17 G54",
    "T1 M06",
    "S10000 M03",
    "M08",
    "G00 X0 Y0 Z10",
    "G01 Z-2 F300",
    "G01 X50 Y0 F800",
    "G03 X60 Y10 I0 J10",
    "G01 X60 Y40",
    "G00 Z10",
    "M09",
    "M05",
    "T2 M06",
    "S6000 M04",
    "M07",
    "G00 X15 Y15 Z5",
    "G01 Z-4 F250",
    "G00 Z10",
    "M09",
    "M05",
    "M30",
    "%",
  ].join("\n");

  const res = verifyGcodeFormal(cleanProgram, {
    envelope: { x: [0, 100], y: [0, 100], z: [-10, 50] },
    expectedUnit: "mm",
    verifySafeZ: true,
  });

  assert.equal(res.verified, true, `Expected verified=true, got: ${JSON.stringify(res.diagnostics)}`);
  assert.equal(res.diagnostics.length, 0);
  assert.equal(res.units, "mm");
  assert.equal(res.linesChecked, 24);
  assert.deepEqual(res.maxCoordinates.x, [0, 60]);
  assert.deepEqual(res.maxCoordinates.y, [0, 40]);
  assert.deepEqual(res.maxCoordinates.z, [-4, 10]);
  assert.ok(res.cegarReport);
  assert.equal(res.cegarReport.redCount, 0);
  assert.ok(res.cegarReport.greenCount >= 1);
  assert.equal(GCODE_SPINDLE_PROTOCOL.name, "GCODE_SPINDLE_PROTOCOL");
  assert.equal(GCODE_COOLANT_PROTOCOL.name, "GCODE_COOLANT_PROTOCOL");
});

test("G-code Formal Verifier: TypestateDomain detects GCODE_SPINDLE_OFF_CUT (initial & post-M05)", () => {
  const initialOffCut = ["O1001", "G21 G90", "G00 X0 Y0 Z5", "G01 Z-2 F300", "M30"].join("\n");

  const r1 = verifyGcodeFormal(initialOffCut);
  assert.equal(r1.verified, false);
  const d1 = r1.diagnostics.find((d) => d.code === "GCODE_SPINDLE_OFF_CUT");
  assert.ok(d1, `Expected GCODE_SPINDLE_OFF_CUT, got: ${JSON.stringify(r1.diagnostics)}`);
  assert.equal(d1.line, 4);

  const postStopArcCut = [
    "O1002",
    "G21 G90",
    "S8000 M03",
    "G00 X0 Y0 Z5",
    "G01 Z-1 F300",
    "M05",
    "G02 X10 Y10 I5 J0 F400",
    "M30",
  ].join("\n");

  const r2 = verifyGcodeFormal(postStopArcCut);
  assert.equal(r2.verified, false);
  const d2 = r2.diagnostics.find((d) => d.code === "GCODE_SPINDLE_OFF_CUT");
  assert.ok(d2, `Expected GCODE_SPINDLE_OFF_CUT after M05, got: ${JSON.stringify(r2.diagnostics)}`);
  assert.equal(d2.line, 7);
});

test("G-code Formal Verifier: TypestateDomain detects GCODE_TOOLCHANGE_SPINDLE_ON", () => {
  const hotToolChange = ["O1003", "G21 G90", "T1 M06", "S9000 M03", "G00 X10 Y10 Z5", "T2 M06", "M05", "M30"].join(
    "\n",
  );

  const res = verifyGcodeFormal(hotToolChange);
  assert.equal(res.verified, false);
  const diag = res.diagnostics.find((d) => d.code === "GCODE_TOOLCHANGE_SPINDLE_ON");
  assert.ok(diag, `Expected GCODE_TOOLCHANGE_SPINDLE_ON, got: ${JSON.stringify(res.diagnostics)}`);
  assert.equal(diag.line, 6);
});

test("G-code Formal Verifier: TypestateDomain detects GCODE_COOLANT_LEAK on M30/M02 without M09", () => {
  const floodLeak = ["O1004", "G21 G90", "S8000 M03", "M08", "G00 X0 Y0 Z5", "G01 X20 F500", "M05", "M30"].join("\n");

  const rFlood = verifyGcodeFormal(floodLeak);
  assert.equal(rFlood.verified, false);
  const dFlood = rFlood.diagnostics.find((d) => d.code === "GCODE_COOLANT_LEAK");
  assert.ok(dFlood, `Expected GCODE_COOLANT_LEAK for M08, got: ${JSON.stringify(rFlood.diagnostics)}`);
  assert.equal(dFlood.line, 8);

  const mistLeak = ["O1005", "G21 G90", "S8000 M03", "M07", "G00 X0 Y0 Z5", "G01 X20 F500", "M05", "M02"].join("\n");

  const rMist = verifyGcodeFormal(mistLeak);
  assert.equal(rMist.verified, false);
  assert.ok(rMist.diagnostics.some((d) => d.code === "GCODE_COOLANT_LEAK"));
});

test("G-code Formal Verifier: IntervalDomain + CEGAR detects G90/G91 and WHILE-loop GCODE_ENVELOPE_VIOLATION", () => {
  const g90Exceed = ["O1006", "G21 G90", "S8000 M03", "G00 X0 Y0 Z10", "G01 X120 Y20 F600", "M05", "M30"].join("\n");

  const rAbs = verifyGcodeFormal(g90Exceed, {
    envelope: { x: [0, 100], y: [0, 100], z: [-10, 50] },
  });
  assert.equal(rAbs.verified, false);
  assert.ok(rAbs.diagnostics.some((d) => d.code === "GCODE_ENVELOPE_VIOLATION"));
  assert.ok(rAbs.cegarReport && rAbs.cegarReport.redCount >= 1);

  const g91Exceed = [
    "O1007",
    "G21 G90",
    "S8000 M03",
    "G00 X60 Y10 Z5",
    "G91",
    "G01 X55 F500",
    "G90",
    "M05",
    "M30",
  ].join("\n");

  const rInc = verifyGcodeFormal(g91Exceed, {
    envelope: { x: [0, 100], y: [0, 100], z: [-10, 50] },
  });
  assert.equal(rInc.verified, false);
  assert.ok(rInc.diagnostics.some((d) => d.code === "GCODE_ENVELOPE_VIOLATION"));
  assert.deepEqual(rInc.maxCoordinates.x, [0, 115]);

  const whileLoopProgram = [
    "O1008",
    "G21 G90",
    "S8000 M03",
    "#100 = 0",
    "WHILE [#100 LT 5] DO1",
    "G91 G01 X25 F400",
    "#100 = [#100 + 1]",
    "END1",
    "G90",
    "M05",
    "M30",
  ].join("\n");

  const rLoopUnsafe = verifyGcodeFormal(whileLoopProgram, {
    envelope: { x: [0, 100] },
  });
  assert.equal(rLoopUnsafe.verified, false);
  assert.ok(rLoopUnsafe.diagnostics.some((d) => d.code === "GCODE_ENVELOPE_VIOLATION"));
  assert.ok(rLoopUnsafe.cegarReport && rLoopUnsafe.cegarReport.redCount >= 1);

  const rLoopSafe = verifyGcodeFormal(whileLoopProgram, {
    envelope: { x: [0, 150] },
  });
  assert.equal(rLoopSafe.verified, true, `Expected safe WHILE loop, got: ${JSON.stringify(rLoopSafe.diagnostics)}`);
  assert.deepEqual(rLoopSafe.maxCoordinates.x, [0, 125]);
});

test("G-code Formal Verifier: detects rapid plunge GCODE_RAPID_COLLISION and respects verifySafeZ", () => {
  const rapidPlunge = ["O1009", "G21 G90", "S8000 M03", "G00 X10 Y10 Z10", "G00 Z-5", "M05", "M30"].join("\n");

  const rUnsafe = verifyGcodeFormal(rapidPlunge);
  assert.equal(rUnsafe.verified, false);
  const diag = rUnsafe.diagnostics.find((d) => d.code === "GCODE_RAPID_COLLISION");
  assert.ok(diag, `Expected GCODE_RAPID_COLLISION, got: ${JSON.stringify(rUnsafe.diagnostics)}`);
  assert.equal(diag.line, 5);

  const rDisabled = verifyGcodeFormal(rapidPlunge, { verifySafeZ: false });
  assert.equal(rDisabled.verified, true);
  assert.equal(rDisabled.diagnostics.length, 0);
});

test("G-code Formal Verifier: DimensionalTheoryOracle detects mid-program unit switching and expectedUnit mismatch", () => {
  const midSwitch = ["O1010", "G20 G90", "S8000 M03", "G00 X1.0 Y1.0 Z0.5", "G21", "G01 X25.4 F300", "M05", "M30"].join(
    "\n",
  );

  const rSwitch = verifyGcodeFormal(midSwitch);
  assert.equal(rSwitch.verified, false);
  const dSwitch = rSwitch.diagnostics.find((d) => d.code === "GCODE_UNIT_MISMATCH");
  assert.ok(dSwitch, `Expected GCODE_UNIT_MISMATCH on G20->G21 switch, got: ${JSON.stringify(rSwitch.diagnostics)}`);
  assert.equal(dSwitch.line, 5);

  const inchProgram = ["O1011", "G20 G90", "S8000 M03", "G00 X1.0 Y1.0 Z0.25", "G01 Z-0.1 F10", "M05", "M30"].join(
    "\n",
  );

  const rExpectedMm = verifyGcodeFormal(inchProgram, { expectedUnit: "mm" });
  assert.equal(rExpectedMm.verified, false);
  assert.ok(rExpectedMm.diagnostics.some((d) => d.code === "GCODE_UNIT_MISMATCH"));

  const rExpectedIn = verifyGcodeFormal(inchProgram, { expectedUnit: "in" });
  assert.equal(rExpectedIn.verified, true);
  assert.equal(rExpectedIn.units, "in");
});

test("G-code Formal Verifier: LSP validateGCode surfaces formal diagnostics in real time", () => {
  const faultyProgram = [
    "O1012",
    "G21 G90",
    "M08",
    "G00 Z-3",
    "G01 X20 F500",
    "S8000 M03",
    "T2 M06",
    "G20",
    "M30",
  ].join("\n");

  const diags = validateGCode(faultyProgram, "faulty-formal.nc");
  const codes = new Set(diags.map((d) => d.code));

  assert.ok(codes.has("GCODE_RAPID_COLLISION"), `Missing GCODE_RAPID_COLLISION in ${JSON.stringify(diags)}`);
  assert.ok(codes.has("GCODE_SPINDLE_OFF_CUT"), `Missing GCODE_SPINDLE_OFF_CUT in ${JSON.stringify(diags)}`);
  assert.ok(
    codes.has("GCODE_TOOLCHANGE_SPINDLE_ON"),
    `Missing GCODE_TOOLCHANGE_SPINDLE_ON in ${JSON.stringify(diags)}`,
  );
  assert.ok(codes.has("GCODE_UNIT_MISMATCH"), `Missing GCODE_UNIT_MISMATCH in ${JSON.stringify(diags)}`);
  assert.ok(codes.has("GCODE_COOLANT_LEAK"), `Missing GCODE_COOLANT_LEAK in ${JSON.stringify(diags)}`);

  for (const d of diags) {
    assert.equal(d.source, "modelscript-gcode");
    assert.ok(d.range.end.character > d.range.start.character);
  }
});
