// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  lintCfdModel,
  parseSu2Config,
  projectMachinedPocketToCfd,
  type AstmE3012UmpLike,
  type HeightfieldMeshExport,
} from "../src/index.js";

function makePocketMesh(pocketDepthMm: number, pocketHalfWidthMm = 12): HeightfieldMeshExport {
  const nx = 12;
  const ny = 12;
  const minX = -25;
  const maxX = 25;
  const minY = -25;
  const maxY = 25;
  const minZ = -25;
  const maxZ = 0;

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
      const inPocket = Math.abs(px) <= pocketHalfWidthMm && Math.abs(py) <= pocketHalfWidthMm;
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

function makeSampleUmp(peakCuttingPowerKw = 1.2, materialId = "Ti-6Al-4V"): AstmE3012UmpLike {
  return {
    standard: "ASTM E3012-20",
    programName: "Deep_Pocket_Roughing",
    format: "gcode",
    material: {
      id: materialId,
      name: materialId === "Ti-6Al-4V" ? "Titanium Ti-6Al-4V" : "Aluminum 6061-T6",
      densityKgPerM3: materialId === "Ti-6Al-4V" ? 4430 : 2700,
      specificCuttingEnergyJPerMm3: materialId === "Ti-6Al-4V" ? 3.85 : 1.15,
    },
    inputs: {
      stockVolumeMm3: 62_500,
      stockMassKg: 0.277,
      coolantVolumeL: 1.2,
    },
    transformations: {
      peakMrrCm3Min: 12.0,
      avgMrrCm3Min: 8.5,
      peakCuttingPowerKw,
      peakCuttingForceN: 680,
      peakSpindleTorqueNm: 2.1,
    },
    operations: [
      {
        opLabel: "T2 Pocket Finish",
        toolId: 2,
        toolDiameterMm: 6,
        peakCuttingForceN: 680,
        peakSpindleTorqueNm: 2.1,
      },
    ],
  };
}

describe("NIST UMP (ASTM E3012) to CFD Thermal-Fluid Bridge", () => {
  it("generates a valid SU2 CFD boundary & thermal deck that parses and passes linting", () => {
    const mesh = makePocketMesh(10, 12);
    const ump = makeSampleUmp(1.2);

    const res = projectMachinedPocketToCfd(mesh, ump, [0, 0, -10], {
      coolantMode: "flood",
      nozzleVelocityMS: 14,
      coolantTempK: 295,
      ambientTempK: 298,
      heatPartitionRatio: 0.6,
    });

    assert.strictEqual(res.metrics.coolantMode, "flood");
    assert.ok(Math.abs(res.metrics.pocketDepthMm - 10) < 1e-3);
    assert.ok(res.metrics.nozzleReachabilityScore > 0 && res.metrics.nozzleReachabilityScore <= 1);
    assert.ok(res.metrics.heatFluxWPerM2 > 0);
    assert.ok(res.metrics.peakCuttingZoneTempK > 295);

    assert.ok(res.caseDeckText.includes("MARKER_INLET="));
    assert.ok(res.caseDeckText.includes("MARKER_OUTLET="));
    assert.ok(res.caseDeckText.includes("MARKER_HEATFLUX="));
    assert.ok(res.caseDeckText.includes("MARKER_ISOTHERMAL="));

    const parsed = parseSu2Config(res.caseDeckText);
    assert.strictEqual(parsed.syntaxErrors?.length ?? 0, 0, "CFD case deck must parse without syntax errors");

    const diagnostics = lintCfdModel(parsed);
    assert.strictEqual(diagnostics.length, 0, `Unexpected CFD lint diagnostics: ${JSON.stringify(diagnostics)}`);

    assert.strictEqual(parsed.inletMarker, "coolant_nozzle");
    assert.strictEqual(parsed.outletMarker, "pocket_outlet");
    assert.ok(parsed.markers.has("cutting_zone"));
    assert.ok(parsed.markers.has("pocket_floor"));
    assert.ok(parsed.markers.has("pocket_walls"));
    assert.ok(parsed.markers.has("stock_ambient_wall"));
  });

  it("scales cutting-zone heat flux linearly with heatPartitionRatio and cutting power", () => {
    const mesh = makePocketMesh(8, 12);
    const base = projectMachinedPocketToCfd(mesh, makeSampleUmp(1.0), [0, 0, -8], {
      heatPartitionRatio: 0.4,
    });
    const doubled = projectMachinedPocketToCfd(mesh, makeSampleUmp(2.0), [0, 0, -8], {
      heatPartitionRatio: 0.4,
    });
    const higherPartition = projectMachinedPocketToCfd(mesh, makeSampleUmp(1.0), [0, 0, -8], {
      heatPartitionRatio: 0.8,
    });

    assert.ok(Math.abs(doubled.metrics.heatFluxWPerM2 / base.metrics.heatFluxWPerM2 - 2.0) < 1e-3);
    assert.ok(Math.abs(higherPartition.metrics.heatFluxWPerM2 / base.metrics.heatFluxWPerM2 - 2.0) < 1e-3);
  });

  it("reduces nozzle reachability score as pocket depth increases", () => {
    const shallow = projectMachinedPocketToCfd(makePocketMesh(2, 10), makeSampleUmp(1.0), [0, 0, -2]);
    const deep = projectMachinedPocketToCfd(makePocketMesh(20, 10), makeSampleUmp(1.0), [0, 0, -20]);

    assert.ok(shallow.metrics.pocketDepthMm < deep.metrics.pocketDepthMm);
    assert.ok(
      shallow.metrics.nozzleReachabilityScore > deep.metrics.nozzleReachabilityScore,
      `Expected shallow reachability (${shallow.metrics.nozzleReachabilityScore}) > deep (${deep.metrics.nozzleReachabilityScore})`,
    );
  });

  it("orders convective cooling and peak temperatures across flood, mql, and dry modes", () => {
    const mesh = makePocketMesh(10, 12);
    const ump = makeSampleUmp(1.5, "Ti-6Al-4V");

    const flood = projectMachinedPocketToCfd(mesh, ump, [0, 0, -10], { coolantMode: "flood" });
    const mql = projectMachinedPocketToCfd(mesh, ump, [0, 0, -10], { coolantMode: "mql" });
    const dry = projectMachinedPocketToCfd(mesh, ump, [0, 0, -10], { coolantMode: "dry" });

    assert.ok(
      flood.metrics.convectiveHeatTransferCoeffWPerM2K > mql.metrics.convectiveHeatTransferCoeffWPerM2K &&
        mql.metrics.convectiveHeatTransferCoeffWPerM2K > dry.metrics.convectiveHeatTransferCoeffWPerM2K,
      "Expected HTC ordering: flood > mql > dry",
    );
    assert.ok(
      flood.metrics.peakCuttingZoneTempK < mql.metrics.peakCuttingZoneTempK &&
        mql.metrics.peakCuttingZoneTempK < dry.metrics.peakCuttingZoneTempK,
      "Expected temperature ordering: flood < mql < dry",
    );
  });
});
