// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderSwmm3dTerrainSvg } from "../src/swmm-3d-builder.js";

describe("SWMM 3D Isometric Terrain Builder", () => {
  it("renders 3D terrain mesh, manholes, storage, conduits, and HGL stems", () => {
    const svg = renderSwmm3dTerrainSvg({
      title: "3D Stormwater Test",
      junctions: [
        { id: "J1", elevation: 25, maxDepth: 3, x: 0, y: 0 },
        { id: "J2", elevation: 22, maxDepth: 3, x: 100, y: 50 },
      ],
      storage: new Map([["POND1", { id: "POND1", elevation: 20, maxDepth: 4, x: 200, y: 100 }]]),
      outfalls: [{ id: "OF1", elevation: 18, type: "FREE", x: 300, y: 120 }],
      conduits: [
        { id: "C1", inletNode: "J1", outletNode: "J2", length: 120, roughness: 0.013, capacityFraction: 0.6 },
        { id: "C2", inletNode: "J2", outletNode: "POND1", length: 120, roughness: 0.013, capacityFraction: 1.1 },
      ],
      nodeDepths: { J1: 3.5, J2: 1.2, POND1: 1.8, OF1: 0.4 },
    });
    assert.ok(svg.startsWith("<svg"));
    assert.ok(svg.includes("swmm-3d-terrain"));
    assert.ok(svg.includes("swmm-3d-links"));
    assert.ok(svg.includes("POND1"));
    assert.ok(svg.includes("#ef4444"), "Flooded J1 should render red HGL stem");
  });

  it("returns empty string for empty model", () => {
    const svg = renderSwmm3dTerrainSvg({ junctions: [], outfalls: [], conduits: [] });
    assert.equal(svg, "");
  });
});
