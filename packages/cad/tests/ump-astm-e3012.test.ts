// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  HeightfieldMillingEngine,
  detectRapidStockCollisions,
  evaluateUmpFromMachiningProgram,
  exportHeightfieldToMesh,
  parseMachiningSource,
} from "../src/index.js";

console.log("=== Testing NIST UMP (ASTM E3012) Machining Kernel ===");

// 1. Mass, energy, CO2e, Taylor wear, and cost conservation on multi-op G-code
{
  const gcode = `
    (STOCK 120 80 25)
    (OP: T1 Rough Pocket)
    T01 M06
    (TOOL D=12)
    S7000 M03
    G21 G90 G17
    G0 X-30 Y-15 Z12
    G1 Z-6 F300
    G1 X30 Y-15 F700
    G1 X30 Y15
    G1 X-30 Y15
    G1 X-30 Y-15
    G0 Z12
    M05
    M30
  `;
  const prog = parseMachiningSource(gcode);
  const ump = evaluateUmpFromMachiningProgram(prog, { material: "6061-T6" });

  assert.strictEqual(ump.standard, "ASTM E3012-20");
  assert.strictEqual(ump.material.id, "6061-T6");
  assert(ump.outputs.cycleTimeSec > 0, "Cycle time must be positive");
  assert(ump.outputs.totalEnergyKwh > ump.outputs.activeCuttingEnergyKwh, "Total energy includes spindle/idle");
  assert(Math.abs(ump.outputs.scope2Co2Kg - ump.outputs.totalEnergyKwh * 0.386) < 1e-4, "CO2e matches grid factor");
  assert(
    Math.abs(ump.inputs.stockMassKg - (ump.outputs.swarfMassKg + ump.outputs.finalPartMassKg)) < 1e-3,
    "Mass balance: stock = swarf + finalPart",
  );
  assert(ump.outputs.unitCostUsd > 0, "Unit cost must be positive");
  assert(ump.operations.length >= 1, "Operation summary populated");
  assert.strictEqual(ump.collisions.length, 0, "Clean rapid retract should have 0 rapid collisions");
  console.log(
    `  ✓ ASTM E3012 UMP: cycle=${ump.outputs.cycleTimeSec.toFixed(1)}s, E=${ump.outputs.totalEnergyKwh.toFixed(4)}kWh, CO2=${ump.outputs.scope2Co2Kg.toFixed(4)}kg, cost=$${ump.outputs.unitCostUsd.toFixed(2)}`,
  );
}

// 2. Rapid-through-stock collision witness detection
{
  const unsafeGcode = `
    (STOCK 80 80 20)
    G21 G90
    G0 X-20 Y0 Z10
    G0 X20 Y0 Z-4
    M30
  `;
  const unsafeProg = parseMachiningSource(unsafeGcode);
  const collisions = detectRapidStockCollisions(unsafeProg, { gridResolution: 64 });
  assert(collisions.length >= 1, "Rapid move dipping to Z=-4 inside stock should emit collision witness");
  assert(collisions[0]!.penetrationMm > 3.5);
  console.log(`  ✓ Rapid collision detected: ${collisions[0]!.message}`);
}

// 3. Watertight heightfield mesh export for FEA/CFD/QIF
{
  const prog = parseMachiningSource(`
    (STOCK 60 60 15)
    G21 G90
    G0 X-10 Y0 Z5
    G1 Z-4 F300
    G1 X10 Y0 F600
    G0 Z5
    M30
  `);
  const engine = new HeightfieldMillingEngine(prog, { resolutionX: 24, resolutionY: 24 });
  engine.stepToProgress(1.0, 1.0);
  const mesh = exportHeightfieldToMesh(engine);
  assert.strictEqual(mesh.vertexCount, 24 * 24 * 2);
  const expectedTris = 23 * 23 * 4 + 23 * 4 * 2;
  assert.strictEqual(mesh.triangleCount, expectedTris);
  assert.strictEqual(mesh.indices.length, expectedTris * 3);
  console.log(`  ✓ Heightfield mesh export: ${mesh.vertexCount} verts, ${mesh.triangleCount} tris`);
}

console.log("All NIST UMP (ASTM E3012) tests passed!");
