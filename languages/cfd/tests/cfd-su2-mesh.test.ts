// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { parseSu2MeshSurface } from "../src/index.js";

describe("SU2 ASCII Mesh Surface Parsing (2D & 3D)", () => {
  it("parses NDIME=2 mesh with trailing point IDs, vtkType=5/9 elements, and vtkType=3 boundary markers", () => {
    const su2 = `% 2D airfoil domain snippet
NDIME= 2
NELEM= 3
5 0 1 3 0
5 1 2 3 1
9 2 4 5 3 2
NPOIN= 6
0.0 0.0 0
1.0 0.0 1
1.0 0.5 2
0.5 0.25 3
2.0 0.5 4
2.0 0.25 5
NMARK= 2
MARKER_TAG= airfoil
MARKER_ELEMS= 2
3 0 1
3 1 3
MARKER_TAG= farfield
MARKER_ELEMS= 1
3 4 5
`;

    const mesh = parseSu2MeshSurface(su2, ["airfoil"]);
    assert.ok(mesh, "Expected non-null surface for NDIME=2 SU2 mesh");
    assert.strictEqual(mesh.positions.length, 6 * 3);
    // All z coordinates must be 0 (not point index 0..5!)
    for (let i = 2; i < mesh.positions.length; i += 3) {
      assert.strictEqual(mesh.positions[i], 0);
    }
    // 2 triangles (vtkType=5) + 1 quad split into 2 triangles (vtkType=9) = 4 triangles
    assert.strictEqual(mesh.indices.length, 4 * 3);
    assert.ok(mesh.edgeIndices && mesh.edgeIndices.length === 4, "Expected airfoil boundary segments");
    for (const v of mesh.positions) {
      assert.ok(Number.isFinite(v));
    }
    for (const idx of mesh.indices) {
      assert.ok(Number.isInteger(idx) && idx >= 0 && idx < 6);
    }
  });

  it("parses NDIME=2 mesh without trailing point ID column on NPOIN rows", () => {
    const su2 = `NDIME= 2
NPOIN= 4
0.0 0.0
1.0 0.0
1.0 1.0
0.0 1.0
NELEM= 1
9 0 1 2 3
NMARK= 1
MARKER_TAG= wall
MARKER_ELEMS= 2
3 0 1
3 2 3
`;
    const mesh = parseSu2MeshSurface(su2, ["wall"]);
    assert.ok(mesh);
    assert.strictEqual(mesh.positions.length, 12);
    assert.strictEqual(mesh.indices.length, 6);
    assert.deepStrictEqual(
      mesh.positions.filter((_, idx) => idx % 3 === 2),
      [0, 0, 0, 0],
    );
  });

  it("extrudes NDIME=2 boundary-only vtkType=3 MARKER_TAG segments when NELEM has no 2D cells", () => {
    const su2 = `NDIME= 2
NPOIN= 4
0.0 0.0 0
0.5 0.1 1
1.0 0.0 2
0.5 -0.1 3
NELEM= 0
NMARK= 1
MARKER_TAG= airfoil
MARKER_ELEMS= 4
3 0 1
3 1 2
3 2 3
3 3 0
`;
    const mesh = parseSu2MeshSurface(su2, ["airfoil"]);
    assert.ok(mesh);
    // 4 boundary vertices extruded into 8 vertices (front + back Z planes)
    assert.strictEqual(mesh.positions.length, 8 * 3);
    // 4 line segments extruded into 8 triangles
    assert.strictEqual(mesh.indices.length, 8 * 3);
    const zVals = new Set(mesh.positions.filter((_, idx) => idx % 3 === 2));
    assert.strictEqual(zVals.size, 2);
  });

  it("parses NDIME=3 mesh preferring wall markers and falling back to tet boundary faces", () => {
    const su2Markers = `NDIME= 3
NPOIN= 4
0 0 0 0
1 0 0 1
0 1 0 2
0 0 1 3
NELEM= 1
10 0 1 2 3 0
NMARK= 2
MARKER_TAG= wing_wall
MARKER_ELEMS= 1
5 0 1 2
MARKER_TAG= farfield
MARKER_ELEMS= 1
5 1 2 3
`;
    const wingMesh = parseSu2MeshSurface(su2Markers, ["wing_wall"]);
    assert.ok(wingMesh);
    assert.strictEqual(wingMesh.positions.length, 3 * 3);
    assert.strictEqual(wingMesh.indices.length, 3);

    const su2TetsOnly = `NDIME= 3
NPOIN= 4
0 0 0
1 0 0
0 1 0
0 0 1
NELEM= 1
10 0 1 2 3
`;
    const tetMesh = parseSu2MeshSurface(su2TetsOnly);
    assert.ok(tetMesh);
    assert.strictEqual(tetMesh.positions.length, 4 * 3);
    assert.strictEqual(tetMesh.indices.length, 4 * 3);
  });

  it("parses cached real NACA0012 NDIME=2 SU2 mesh if present", () => {
    const cachedMeshPath = path.resolve(process.cwd(), "../../.cache/golden-io/cfd/mesh_NACA0012_inv.su2");
    if (!fs.existsSync(cachedMeshPath)) return;

    const su2Text = fs.readFileSync(cachedMeshPath, "utf8");
    const mesh = parseSu2MeshSurface(su2Text, ["airfoil"]);
    assert.ok(mesh, "Expected real NACA0012 SU2 mesh to parse");
    assert.strictEqual(mesh.positions.length, 5233 * 3);
    assert.strictEqual(mesh.indices.length, 10216 * 3);
    assert.ok(mesh.edgeIndices && mesh.edgeIndices.length === 200 * 2);
    for (let i = 2; i < mesh.positions.length; i += 3) {
      assert.strictEqual(mesh.positions[i], 0);
    }
  });
});
