// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  HeightfieldMillingEngine,
  inferStockFromSegments,
  parseMachiningSource,
  type MachiningProgram,
} from "../src/index.js";

console.log("=== Testing 2.5D Heightfield Milling Simulator ===");

// 1. Linear cut & plunge test + fading buffers + scrubbing parity
{
  const program: MachiningProgram = {
    name: "PocketAndHole",
    format: "gcode",
    units: "mm",
    stock: { min: [-25, -25, -15], max: [25, 25, 0], material: "6061-T6" },
    tools: {
      1: { id: 1, name: "T1 Flat 10", type: "flat", diameter: 10, fluteLength: 25 },
      2: { id: 2, name: "T2 Drill 8", type: "drill", diameter: 8, fluteLength: 25 },
    },
    segments: [
      { kind: "rapid", start: [0, 0, 10], end: [-10, 0, 5], toolId: 1 },
      { kind: "plunge", start: [-10, 0, 5], end: [-10, 0, -5], toolId: 1 },
      { kind: "cut", start: [-10, 0, -5], end: [10, 0, -5], toolId: 1 },
      { kind: "rapid", start: [10, 0, -5], end: [10, 0, 5], toolId: 1 },
      { kind: "rapid", start: [10, 0, 5], end: [0, 12, 5], toolId: 2 },
      { kind: "plunge", start: [0, 12, 5], end: [0, 12, -8], toolId: 2 },
    ],
  };

  const engine = new HeightfieldMillingEngine(program, {
    resolutionX: 64,
    resolutionY: 64,
    keyframeInterval: 2,
  });

  // Initial state at progress=0 -> flat stock top
  const s0 = engine.stepToProgress(0, 0);
  assert.strictEqual(s0.removedVolumeRatio, 0);
  for (let i = 0; i < engine.currentZ.length; i++) {
    assert.strictEqual(engine.currentZ[i], 0);
    assert.strictEqual(engine.cutTime[i], -1);
  }

  // Step through mid-cut (0.5) and full (1.0)
  const sMid = engine.stepToProgress(0.5, 1.0);
  assert(sMid.removedVolumeRatio > 0, "Linear cut should remove material");

  const sFull = engine.stepToProgress(1.0, 2.0);
  assert(sFull.removedVolumeRatio >= sMid.removedVolumeRatio, "Removed volume must be monotonically non-decreasing");

  // Verify center of slot (0, 0) was carved to -5 and recorded prevZ=0 and valid cutTime
  const cx = Math.round(((0 - -25) / 50) * 63);
  const cy = Math.round(((0 - -25) / 50) * 63);
  const centerIdx = cy * 64 + cx;
  assert(
    Math.abs(engine.currentZ[centerIdx]! - -5) < 0.01,
    `Expected center Z ~ -5, got ${engine.currentZ[centerIdx]}`,
  );
  assert.strictEqual(engine.prevZ[centerIdx], 0, "prevZ should retain pre-cut stock top for fading");
  assert(engine.cutTime[centerIdx]! >= 0, "cutTime should be stamped when cut");

  // Verify scrub parity: scrub back to 0.45 and compare against fresh engine stepped directly to 0.45
  engine.stepToProgress(0.45, 3.0);
  const directEngine = new HeightfieldMillingEngine(program, {
    resolutionX: 64,
    resolutionY: 64,
    keyframeInterval: 2,
  });
  directEngine.stepToProgress(0.45, 3.0);

  for (let i = 0; i < engine.currentZ.length; i++) {
    assert.strictEqual(
      engine.currentZ[i],
      directEngine.currentZ[i],
      `Scrubbing backward to 0.45 must match direct step at cell ${i}`,
    );
  }
  console.log("  ✓ Heightfield linear cut, plunge, fade buffers, and scrub parity passed");
}

// 2. Universal browser parser tests across G-code, APT, Excellon, HPGL, STEP-NC
{
  const gcode = `
    (STOCK 100 80 20)
    (TOOL D=12)
    G21 G90
    G0 X-20 Y0 Z5
    G1 Z-4 F300
    G1 X20 Y0 F600
    G3 X20 Y20 I0 J10
    M30
  `;
  const gProg = parseMachiningSource(gcode);
  assert.strictEqual(gProg.format, "gcode");
  assert(gProg.segments.length >= 6);
  assert.strictEqual(gProg.tools[1]?.diameter, 12);

  const apt = `
    PARTNO SAMPLE_PART
    UNITS/MM
    CUTTER/ 10.0
    RAPID
    GOTO/ 0, 0, 10
    GOTO/ 0, 0, -5
    GOTO/ 40, 0, -5
  `;
  const aptProg = parseMachiningSource(apt);
  assert.strictEqual(aptProg.format, "apt");
  assert.strictEqual(aptProg.segments.length, 3);
  assert.strictEqual(aptProg.tools[1]?.diameter, 10);

  const excellon = `
    M48
    METRIC,TZ
    T01C0.8
    %
    T01
    X10.0Y10.0
    X20.0Y15.0
    M30
  `;
  const exProg = parseMachiningSource(excellon);
  assert.strictEqual(exProg.format, "excellon");
  assert.strictEqual(exProg.segments.length, 6);
  assert.strictEqual(exProg.tools[1]?.type, "drill");

  const hpgl = `IN;SP1;PU0,0;PD400,0,400,400,0,400,0,0;PU;`;
  const hpProg = parseMachiningSource(hpgl);
  assert.strictEqual(hpProg.format, "hpgl");
  assert(hpProg.segments.some((s) => s.kind === "cut"));

  const stepNc = `
    ISO-10303-21;
    DATA;
    #10 = MILLING_CUTTING_TOOL('EM10', $, 10.0);
    #20 = CARTESIAN_POINT('P0', (0.0, 0.0, 0.0));
    #21 = AXIS2_PLACEMENT_3D('A0', #20, $, $);
    #30 = BLOCK('STOCK', #21, 80.0, 60.0, 20.0);
    #40 = CARTESIAN_POINT('C1', (10.0, 10.0, -5.0));
    #41 = CARTESIAN_POINT('C2', (50.0, 10.0, -5.0));
    #50 = POLYLINE('PATH', (#40, #41));
    #60 = MACHINING_WORKINGSTEP('WS1', $, $, #50, $);
    ENDSEC;
    END-ISO-10303-21;
  `;
  const sProg = parseMachiningSource(stepNc);
  assert.strictEqual(sProg.format, "step-nc");
  assert(sProg.segments.length >= 3);
  assert.strictEqual(sProg.stock.max[0], 80);

  const inferred = inferStockFromSegments(gProg.segments, gProg.tools);
  assert(inferred.max[0] > inferred.min[0]);
  console.log("  ✓ Universal parseMachiningSource passed for G-code, APT, Excellon, HPGL, STEP-NC");
}

console.log("All Milling Simulator tests passed!");
