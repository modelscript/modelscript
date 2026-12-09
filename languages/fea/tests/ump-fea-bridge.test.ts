// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  lintFeaModel,
  parseInpDeck,
  projectMachinedStockToFea,
  type AstmE3012UmpLike,
  type HeightfieldMeshExport,
} from "../src/index.js";

/**
 * Helper building a watertight heightfield mesh (top + bottom grids) with an optional pocket.
 */
function makePocketHeightfieldMesh(options: {
  nx?: number;
  ny?: number;
  minX?: number;
  maxX?: number;
  minY?: number;
  maxY?: number;
  minZ?: number;
  maxZ?: number;
  pocketDepthMm?: number;
}): HeightfieldMeshExport {
  const nx = options.nx ?? 10;
  const ny = options.ny ?? 10;
  const minX = options.minX ?? -25;
  const maxX = options.maxX ?? 25;
  const minY = options.minY ?? -25;
  const maxY = options.maxY ?? 25;
  const minZ = options.minZ ?? -20;
  const maxZ = options.maxZ ?? 0;
  const pocketDepthMm = options.pocketDepthMm ?? 12;

  const topCount = nx * ny;
  const vertexCount = topCount * 2;
  const vertices = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const dx = (maxX - minX) / (nx - 1);
  const dy = (maxY - minY) / (ny - 1);

  for (let iy = 0; iy < ny; iy++) {
    const py = minY + iy * dy;
    for (let ix = 0; ix < nx; ix++) {
      const px = minX + ix * dx;
      const idx = iy * nx + ix;
      const inPocket = Math.abs(px) <= 10 && Math.abs(py) <= 10;
      const pz = inPocket ? maxZ - pocketDepthMm : maxZ;

      const tOff = idx * 3;
      vertices[tOff] = px;
      vertices[tOff + 1] = py;
      vertices[tOff + 2] = pz;
      normals[tOff] = 0;
      normals[tOff + 1] = 0;
      normals[tOff + 2] = 1;

      const bOff = (topCount + idx) * 3;
      vertices[bOff] = px;
      vertices[bOff + 1] = py;
      vertices[bOff + 2] = minZ;
      normals[bOff] = 0;
      normals[bOff + 1] = 0;
      normals[bOff + 2] = -1;
    }
  }

  return {
    vertices,
    indices: new Uint32Array(0),
    normals,
    vertexCount,
    triangleCount: 0,
  };
}

function makeSampleUmp(peakCuttingForceN = 450): AstmE3012UmpLike {
  return {
    standard: "ASTM E3012-20",
    programName: "Pocket_Bracket_Op1",
    format: "gcode",
    material: {
      id: "6061-T6",
      name: "Aluminum 6061-T6",
      densityKgPerM3: 2700,
      specificCuttingEnergyJPerMm3: 1.15,
    },
    inputs: {
      stockVolumeMm3: 50_000,
      stockMassKg: 0.135,
      coolantVolumeL: 0.4,
    },
    transformations: {
      peakMrrCm3Min: 18.5,
      avgMrrCm3Min: 12.1,
      peakCuttingPowerKw: 0.85,
      peakCuttingForceN,
      peakSpindleTorqueNm: 1.45,
    },
    operations: [
      {
        opLabel: "T1 Pocket Roughing",
        toolId: 1,
        toolDiameterMm: 8,
        peakCuttingForceN,
        peakSpindleTorqueNm: 1.45,
      },
    ],
    telemetry: [
      {
        time: 0.5,
        stepIndex: 1,
        x_mm: 0,
        y_mm: 0,
        z_mm: -6,
        feedrate_mm_min: 600,
        spindle_rpm: 8000,
        mrr_cm3_min: 9.0,
        cutting_power_kW: 0.425,
        removed_volume_pct: 12,
      },
      {
        time: 1.5,
        stepIndex: 2,
        x_mm: 4,
        y_mm: 2,
        z_mm: -12,
        feedrate_mm_min: 800,
        spindle_rpm: 8000,
        mrr_cm3_min: 18.5,
        cutting_power_kW: 0.85,
        removed_volume_pct: 35,
      },
    ],
  };
}

describe("NIST UMP (ASTM E3012) to FEA Structural Bridge", () => {
  it("generates a valid CalculiX/ModelScript .inp deck that parses and passes linting", () => {
    const mesh = makePocketHeightfieldMesh({ pocketDepthMm: 12 });
    const ump = makeSampleUmp(450);

    const result = projectMachinedStockToFea(mesh, ump, [0, 0, -12], { maxNodesInDeck: 72 });

    assert.ok(result.deckText.includes("*NODE"));
    assert.ok(result.deckText.includes("*ELEMENT, TYPE=C3D8"));
    assert.ok(result.deckText.includes("*BOUNDARY"));
    assert.ok(result.deckText.includes("*CLOAD"));
    assert.ok(result.deckText.includes("*MATERIAL, NAME=MAT_6061_T6"));
    assert.ok(result.deckText.includes("*ELASTIC"));

    const parsed = parseInpDeck(result.deckText);
    assert.strictEqual(parsed.syntaxErrors?.length ?? 0, 0, "Generated deck must have zero syntax errors");

    const diagnostics = lintFeaModel(parsed).filter((d) => d.severity === "error");
    assert.strictEqual(diagnostics.length, 0, `Unexpected FEA lint errors: ${JSON.stringify(diagnostics)}`);

    assert.ok(parsed.nodes.size <= 72, `Node count ${parsed.nodes.size} must respect maxNodesInDeck`);
    assert.ok(parsed.elements.size > 0);
    assert.ok(parsed.materials.has("MAT_6061_T6"));

    // Every bottom z = minZ node must be clamped in fixedNodes
    let bottomCount = 0;
    for (const node of parsed.nodes.values()) {
      if (Math.abs(node.z - -20) < 1e-4) {
        bottomCount++;
        assert.ok(parsed.fixedNodes.has(node.id), `Bottom fixture node ${node.id} must be clamped`);
      } else {
        assert.ok(!parsed.fixedNodes.has(node.id), `Top node ${node.id} must not be clamped`);
      }
    }
    assert.strictEqual(result.metrics.clampedNodeCount, bottomCount);
    assert.strictEqual(parsed.fixedNodes.size, result.metrics.clampedNodeCount);

    // Loaded nodes must carry non-zero (Fc, Ff, Fp) force vectors summing to activeForceN
    assert.strictEqual(parsed.nodalLoads.size, result.metrics.loadedNodeCount);
    let sumFx = 0;
    let sumFy = 0;
    let sumFz = 0;
    for (const [fx, fy, fz] of parsed.nodalLoads.values()) {
      sumFx += fx;
      sumFy += fy;
      sumFz += fz;
    }
    const resultant = Math.hypot(sumFx, sumFy, sumFz);
    assert.ok(
      Math.abs(resultant - result.metrics.activeForceN) < 0.5,
      `Resultant CLOAD ${resultant} N should match activeForceN ${result.metrics.activeForceN} N`,
    );
    assert.ok(sumFx > 0 && sumFy > 0 && sumFz < 0, "Should apply (Fc > 0, Ff > 0, Fp < 0)");
  });

  it("scales peak von Mises stress and tip deflection linearly with cutting force", () => {
    const mesh = makePocketHeightfieldMesh({ pocketDepthMm: 16 });
    const lowForce = projectMachinedStockToFea(mesh, makeSampleUmp(300), [0, 0, -16]);
    const highForce = projectMachinedStockToFea(mesh, makeSampleUmp(600), [0, 0, -16]);

    assert.ok(Math.abs(highForce.metrics.activeForceN / lowForce.metrics.activeForceN - 2.0) < 1e-3);
    assert.ok(Math.abs(highForce.metrics.maxVonMisesMpa / lowForce.metrics.maxVonMisesMpa - 2.0) < 1e-3);
    assert.ok(
      Math.abs(highForce.metrics.estimatedTipDeflectionUm / lowForce.metrics.estimatedTipDeflectionUm - 2.0) < 1e-3,
    );
    assert.ok(Math.abs(lowForce.metrics.safetyFactor / highForce.metrics.safetyFactor - 2.0) < 1e-3);
  });

  it("samples instantaneous cutting force when stepProgress is supplied and respects Young's modulus override", () => {
    const mesh = makePocketHeightfieldMesh({ pocketDepthMm: 12 });
    const ump = makeSampleUmp(500);

    const midCut = projectMachinedStockToFea(mesh, ump, [0, 0, -6], {
      stepProgress: 0,
      youngsModulusMpa: 70_000,
    });
    const peakCut = projectMachinedStockToFea(mesh, ump, [4, 2, -12], {
      stepProgress: 1,
      youngsModulusMpa: 140_000,
    });

    assert.ok(midCut.metrics.activeForceN < peakCut.metrics.activeForceN);
    assert.ok(Math.abs(midCut.metrics.activeForceN - 250) < 1e-2);
    assert.ok(Math.abs(peakCut.metrics.activeForceN - 500) < 1e-2);
    assert.ok(peakCut.deckText.includes("140000"));
  });

  it("emits a Verification3DOverlayPayload-compatible structural-fea overlay with hotspot pins", () => {
    const mesh = makePocketHeightfieldMesh({ pocketDepthMm: 18.5 });
    const ump = makeSampleUmp(3500);

    const violated = projectMachinedStockToFea(mesh, ump, [0, 0, -18.5], {
      yieldStrengthMpa: 50,
    });

    const overlay = violated.verificationOverlay;
    assert.strictEqual(overlay.version, 1);
    assert.strictEqual(overlay.kind, "structural-fea");
    assert.strictEqual(overlay.isCertifiedSafe, false);
    assert.strictEqual(overlay.verdict, "violated");
    assert.ok(overlay.pins.length >= 1);
    assert.strictEqual(overlay.pins[0]?.severity, "error");
    assert.strictEqual(overlay.spatialPins.length, overlay.pins.length);
    assert.strictEqual(overlay.counterexamples?.length, 1);
  });
});
