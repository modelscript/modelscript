// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  SdfMillingEngine,
  parseMachiningSource,
  simulateMachiningTelemetry,
  type FiveAxisSegment,
  type MachiningProgram,
} from "../src/index.js";

console.log("=== Testing 5-Axis SDF Milling Engine & Machining Telemetry ===");

// 1. 5-axis angled undercut carving + isosurface extraction
{
  const segments: FiveAxisSegment[] = [
    {
      kind: "cut",
      start: [-15, 0, -5],
      end: [15, 0, -5],
      toolId: 1,
      // 45-degree tilted tool axis to create an angled slot/undercut
      toolAxis: [0, Math.SQRT1_2, Math.SQRT1_2],
    },
  ];
  const program: MachiningProgram = {
    name: "FiveAxisUndercut",
    format: "generic",
    units: "mm",
    stock: { min: [-20, -20, -15], max: [20, 20, 0] },
    tools: {
      1: { id: 1, name: "Ball 8", type: "ball", diameter: 8, fluteLength: 20 },
    },
    segments,
  };

  const engine = new SdfMillingEngine(program, { resolutionX: 24, resolutionY: 24, resolutionZ: 16 });
  const initial = engine.stepToProgress(0, 0);
  assert(initial.mesh.triangles.length > 0, "Initial stock block should produce closed isosurface triangles");
  assert.strictEqual(initial.removedVoxelRatio, 0);

  const carved = engine.stepToProgress(1.0, 1.5);
  assert(carved.removedVoxelRatio > 0.02, `Expected >2% voxels removed, got ${carved.removedVoxelRatio}`);
  assert(carved.mesh.triangles.length > 0, "Carved SDF block should produce valid triangles");
  assert.strictEqual(carved.vertexCutTimes.length, carved.mesh.vertices.length);

  // Scrubbing backward to 0 should restore original solid volume
  const reset = engine.stepToProgress(0, 2.0);
  assert.strictEqual(reset.removedVoxelRatio, 0);
  console.log(
    `  ✓ 5-axis SDF engine carved ${(carved.removedVoxelRatio * 100).toFixed(1)}% voxels (${carved.mesh.triangles.length} tris)`,
  );
}

// 2. Machining physics telemetry simulation
{
  const gcode = `
    (STOCK 120 80 25)
    (TOOL D=12)
    G21 G90 G17
    S8000 M03
    G0 X-20 Y0 Z5
    G1 Z-4 F300
    G1 X20 Y0 F800
    G1 X20 Y20 F800
    G0 Z5
    M30
  `;
  const program = parseMachiningSource(gcode);
  const telemetry = simulateMachiningTelemetry(program);
  assert(telemetry.length >= 5, "Telemetry should contain samples for all segments");
  assert.strictEqual(telemetry[0]!.time, 0);
  assert(telemetry[telemetry.length - 1]!.time > 0, "Elapsed machining time should increase");
  assert(
    telemetry.some((pt) => pt.mrr_cm3_min > 0),
    "Cutting moves should produce positive MRR",
  );
  assert(
    telemetry.some((pt) => pt.cutting_power_kW > 0),
    "Cutting moves should produce positive cutting power",
  );
  assert(
    telemetry[telemetry.length - 1]!.removed_volume_pct >= telemetry[1]!.removed_volume_pct,
    "Removed volume % should be non-decreasing",
  );
  console.log(`  ✓ Machining physics telemetry generated ${telemetry.length} samples`);
}

console.log("All 5-Axis SDF Milling & Telemetry tests passed!");
