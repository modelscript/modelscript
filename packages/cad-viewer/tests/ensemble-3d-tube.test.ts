// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Ensemble3DTube } from "@modelscript/simulate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildAnisotropicTubeMeshData,
  buildSweptRibbonMeshData,
  sampleTubeCrossSectionRing,
} from "../src/zonotope-3d-geometry.js";

describe("3D Ensemble Tubes, Ribbons & Cross-Section Rings", () => {
  it("builds finite anisotropic ellipsoid tube meshes without NaNs on curved and collinear paths", () => {
    const tube: Ensemble3DTube = {
      frameId: "ee",
      bodyName: "EndEffector",
      mode: "ellipsoid-tube",
      times: [0, 0.5, 1.0, 1.5],
      centers: [0, 0, 0, 1, 0, 0, 2, 0.5, 0, 2.5, 1.2, 0.4],
      radii: [0.05, 0.1, 0.02, 0.08, 0.14, 0.03, 0.12, 0.2, 0.05, 0.15, 0.25, 0.06],
      innerRadii: [0.02, 0.03, 0.01, 0.03, 0.05, 0.01, 0.04, 0.07, 0.02, 0.05, 0.08, 0.02],
      principalAxes: [
        1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0.707, 0.707, 0, -0.707, 0.707, 0, 0, 0, 1, 0.707, 0.707,
        0, -0.707, 0.707, 0, 0, 0, 1,
      ],
      robustness: [1.0, 0.5, 0.1, -0.2],
    };

    const outer = buildAnisotropicTubeMeshData(tube, "robustness", 12, false);
    assert.equal(outer.stepCount, 4);
    assert.equal(outer.ringVertexCount, 12);
    assert.equal(outer.positions.length, 4 * 12 * 3);
    assert.equal(outer.normals.length, 4 * 12 * 3);
    assert.equal(outer.colors.length, 4 * 12 * 3);
    assert.equal(outer.indices.length, 3 * 12 * 6);
    for (let i = 0; i < outer.positions.length; i++) {
      assert.ok(Number.isFinite(outer.positions[i]!), `non-finite pos at ${i}`);
      assert.ok(Number.isFinite(outer.normals[i]!), `non-finite normal at ${i}`);
    }

    // Verify last ring vertices turn crimson (rho < 0)
    const lastRingColorOffset = 3 * 12 * 3;
    assert.ok(outer.colors[lastRingColorOffset]! > 0.85);
    assert.ok(outer.colors[lastRingColorOffset + 1]! < 0.35);

    const inner = buildAnisotropicTubeMeshData(tube, "spread", 10, true);
    assert.equal(inner.positions.length, 4 * 10 * 3);
  });

  it("lofts a 1D deterministic swept ribbon with exact quad-strip topology", () => {
    const grid = {
      paramName: "k",
      paramValues: [1, 2, 3],
      positions: [
        // param 0 (3 steps)
        0, 0, 0, 1, 0.2, 0, 2, 0.4, 0,
        // param 1
        0, 0.5, 0, 1, 0.8, 0, 2, 1.0, 0,
        // param 2
        0, 1.0, 0, 1, 1.4, 0, 2, 1.6, 0,
      ],
    };
    const ribbon = buildSweptRibbonMeshData(grid, [1, 1, 1]);
    assert.equal(ribbon.stepCount, 3);
    assert.equal(ribbon.ringVertexCount, 3);
    assert.equal(ribbon.positions.length, 9 * 3);
    assert.equal(ribbon.indices.length, 2 * 2 * 6);
    for (let i = 0; i < ribbon.normals.length; i++) {
      assert.ok(Number.isFinite(ribbon.normals[i]!));
    }
  });

  it("interpolates cross-section slice ring smoothly across playback time", () => {
    const tube: Ensemble3DTube = {
      frameId: "ee",
      bodyName: "EndEffector",
      mode: "zonotope-tube",
      times: [0, 1],
      centers: [0, 0, 0, 2, 0, 0],
      radii: [0.1, 0.1, 0.1, 0.3, 0.3, 0.3],
    };
    const ring = sampleTubeCrossSectionRing(tube, 0.5, 16);
    assert.equal(ring.length, 16 * 3);
    // Centroid of ring at t=0.5 should be [1, 0, 0]
    let sx = 0,
      sy = 0,
      sz = 0;
    for (let i = 0; i < 16; i++) {
      sx += ring[i * 3]!;
      sy += ring[i * 3 + 1]!;
      sz += ring[i * 3 + 2]!;
    }
    assert.ok(Math.abs(sx / 16 - 1.0) < 1e-4);
    assert.ok(Math.abs(sy / 16) < 1e-4);
    assert.ok(Math.abs(sz / 16) < 1e-4);
  });
});
