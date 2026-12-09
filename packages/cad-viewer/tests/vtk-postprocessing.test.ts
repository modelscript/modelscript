// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import {
  clipTrianglesBySlab,
  computeVtkFieldDiff,
  createMetallicCaeMaterial,
  exportProbesToCsv,
  extractTetIsoSurface,
  extractTriangleIsoSurface,
  parseVtkXmlGeometry,
  quantizeContourBand,
  type MetallicCaeUniforms,
  type VtkProbePoint,
} from "../src/VtkRenderer";
import { parseVtu } from "../src/vtu-parser";

function encodeXml(xml: string): Uint8Array {
  return new TextEncoder().encode(xml);
}

describe("@modelscript/cad-viewer VtkRenderer 3D post-processing", () => {
  it("clipTrianglesBySlab splits straddling triangles into 1 or 2 sub-triangles with interpolated attributes", () => {
    // Triangle 0: 1 vertex inside x >= 1 -> 1 sub-triangle
    //   (0, 0, 0) s=0, (2, 0, 0) s=20, (0, 2, 0) s=0
    // Triangle 1: 2 vertices inside x >= 1 -> 2 sub-triangles
    //   (0, 0, 0) s=0, (2, 0, 0) s=20, (2, 2, 0) s=20
    const positions = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 0, 2, 2, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const scalars = new Float32Array([0, 20, 0, 0, 20, 20]);
    const basePositions = new Float32Array(positions);
    const displacements = new Float32Array([0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 2, 0, 0]);

    const res = clipTrianglesBySlab({
      positions,
      normals,
      scalars,
      basePositions,
      displacements,
      sliceAxis: 0,
      minBound: 1.0,
      maxBound: 3.0,
    });

    assert.equal(res.triangleCount, 3, "Expected 1 + 2 = 3 clipped sub-triangles");
    assert.ok(res.scalars);
    assert.ok(res.normals);
    assert.ok(res.displacements);

    for (let i = 0; i < res.triangleCount * 3; i++) {
      const x = res.positions[i * 3]!;
      assert.ok(x >= 1.0 - 1e-6 && x <= 3.0 + 1e-6, `Clipped x=${x} must be inside [1, 3]`);
      // Linear field s = 10 * x and disp_x = x
      assert.ok(
        Math.abs(res.scalars[i]! - 10 * x) < 1e-4,
        `Expected interpolated scalar ${10 * x}, got ${res.scalars[i]}`,
      );
      assert.ok(Math.abs(res.displacements[i * 3]! - x) < 1e-4, `Expected interpolated disp_x=${x}`);
      assert.ok(Math.abs(res.normals[i * 3 + 2]! - 1) < 1e-5);
    }

    // End-to-end slicePlane in parseVtkXmlGeometry clips straddling triangles rather than keeping whole triangles
    const polyXml = encodeXml(`<?xml version="1.0"?>
<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian">
  <PolyData>
    <Piece NumberOfPoints="3" NumberOfPolys="1">
      <PointData Scalars="Temperature">
        <DataArray type="Float32" Name="Temperature" format="ascii">0 100 0</DataArray>
      </PointData>
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">0 0 0 10 0 0 0 10 0</DataArray>
      </Points>
      <Polys>
        <DataArray type="Int32" Name="connectivity" format="ascii">0 1 2</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">3</DataArray>
      </Polys>
    </Piece>
  </PolyData>
</VTKFile>`);

    const parsed = parseVtkXmlGeometry(
      polyXml,
      "Temperature",
      false,
      false,
      0,
      false,
      undefined,
      { axis: "x", position: 5, thickness: 4 }, // slab [3, 7]
    );
    assert.ok(parsed);
    const posAttr = parsed.geometry.getAttribute("position") as THREE.BufferAttribute;
    const vScalars = parsed.geometry.userData.vertexScalars as Float32Array;
    assert.ok(posAttr.count >= 6, "Straddling slab [3, 7] must split triangle into >= 2 sub-triangles (6+ verts)");
    for (let i = 0; i < posAttr.count; i++) {
      const x = posAttr.getX(i);
      assert.ok(x >= 3 - 1e-5 && x <= 7 + 1e-5, `Vertex x=${x} must be clipped to [3, 7]`);
      assert.ok(Math.abs(vScalars[i]! - 10 * x) < 1e-3, `Expected T=${10 * x} at x=${x}, got ${vScalars[i]}`);
    }
  });

  it("extractTetIsoSurface performs Marching Tetrahedra on linear-field VTK_TETRA cells and falls back to Marching Triangles on PolyData", () => {
    // Single unit tetrahedron with linear field f(x, y, z) = x
    const coords = new Float32Array([
      0,
      0,
      0, // v0: x=0
      1,
      0,
      0, // v1: x=1
      0,
      1,
      0, // v2: x=0
      0,
      0,
      1, // v3: x=0
    ]);
    const tetIndices = [0, 1, 2, 3];
    const pointScalars = new Float32Array([0, 1, 0, 0]);

    const tetIso1 = extractTetIsoSurface(coords, tetIndices, pointScalars, 0.5);
    assert.equal(tetIso1.triangleCount, 1, "1 vertex above threshold -> 1 iso-triangle");
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(tetIso1.positions[i * 3]! - 0.5) < 1e-6, "Iso-triangle vertex must lie on x = 0.5");
    }

    // 2 vertices above threshold (f(x,y,z) = y + z, threshold 0.5 -> v0=0, v1=0, v2=1, v3=1)
    const tetIso2 = extractTetIsoSurface(coords, tetIndices, new Float32Array([0, 0, 1, 1]), 0.5);
    assert.equal(tetIso2.triangleCount, 2, "2 vertices above threshold -> 2 iso-triangles forming quad");

    // End-to-end UnstructuredGrid with VTK_TETRA (type 10)
    const tetXml = encodeXml(`<?xml version="1.0"?>
<VTKFile type="UnstructuredGrid" version="0.1" byte_order="LittleEndian">
  <UnstructuredGrid>
    <Piece NumberOfPoints="4" NumberOfCells="1">
      <PointData Scalars="VonMises">
        <DataArray type="Float32" Name="VonMises" format="ascii">0 100 0 0</DataArray>
      </PointData>
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">0 0 0 10 0 0 0 10 0 0 0 10</DataArray>
      </Points>
      <Cells>
        <DataArray type="Int32" Name="connectivity" format="ascii">0 1 2 3</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">4</DataArray>
        <DataArray type="UInt8" Name="types" format="ascii">10</DataArray>
      </Cells>
    </Piece>
  </UnstructuredGrid>
</VTKFile>`);

    const parsedTet = parseVtkXmlGeometry(tetXml, "VonMises", false, false, 0, true, 50);
    assert.ok(parsedTet?.isoGeometry, "Expected Marching Tetrahedra isoGeometry");
    const isoPos = parsedTet.isoGeometry.getAttribute("position") as THREE.BufferAttribute;
    assert.equal(isoPos.count, 3, "Single tet threshold=50 emits 1 triangle (3 verts)");
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(isoPos.getX(i) - 5.0) < 1e-4, `Expected x=5.0, got ${isoPos.getX(i)}`);
    }

    // Surface-only PolyData fallback: Marching Triangles splits straddling triangle along exact contour
    const triIso = extractTriangleIsoSurface(
      new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]),
      [0, 1, 2],
      new Float32Array([0, 100, 0]),
      40,
    );
    assert.equal(triIso.triangleCount, 1, "1 vertex above 40 -> 1 clipped sub-triangle");
    assert.equal(triIso.segmentCount, 1, "Straddling triangle -> 1 exact iso-contour segment");
    for (let i = 0; i < 3; i++) {
      const x = triIso.positions[i * 3]!;
      assert.ok(x >= 4.0 - 1e-5, `Marching Triangles sub-triangle must lie in x >= 4, got ${x}`);
    }
    assert.ok(Math.abs(triIso.contourPositions[0]! - 4.0) < 1e-5);
    assert.ok(Math.abs(triIso.contourPositions[3]! - 4.0) < 1e-5);
  });

  it("renders unaveraged flat per-cell colors for CellData and exposes raw cellDataArrays in parseVtu", () => {
    // Two adjacent triangles sharing vertices 1 and 2, with distinct CellData values 10 and 90
    const cellVtuXml = `<?xml version="1.0"?>
<VTKFile type="UnstructuredGrid" version="0.1" byte_order="LittleEndian">
  <UnstructuredGrid>
    <Piece NumberOfPoints="4" NumberOfCells="2">
      <CellData Scalars="ElementStress">
        <DataArray type="Float32" Name="ElementStress" format="ascii">10 90</DataArray>
      </CellData>
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">0 0 0 1 0 0 0 1 0 1 1 0</DataArray>
      </Points>
      <Cells>
        <DataArray type="Int32" Name="connectivity" format="ascii">0 1 2 1 3 2</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">3 6</DataArray>
        <DataArray type="UInt8" Name="types" format="ascii">5 5</DataArray>
      </Cells>
    </Piece>
  </UnstructuredGrid>
</VTKFile>`;

    // Check vtu-parser preserves raw cellDataArrays alongside promoted field
    const vtuParsed = parseVtu(cellVtuXml);
    assert.ok(vtuParsed.cellDataArrays?.ElementStress, "Expected raw cellDataArrays.ElementStress");
    assert.equal(vtuParsed.cellDataArrays.ElementStress.numComponents, 1);
    assert.deepEqual(Array.from(vtuParsed.cellDataArrays.ElementStress.values), [10, 90]);
    assert.ok(vtuParsed.fields.some((f) => f.association === "point" && f.name === "ElementStress"));

    // Auto mode falls back to unaveraged CellData when PointData is absent
    const buf = encodeXml(cellVtuXml);
    const cellGeom = parseVtkXmlGeometry(
      buf,
      "ElementStress",
      false,
      false,
      0,
      false,
      undefined,
      null,
      "turbo",
      false,
      undefined,
      undefined,
      36,
      "auto",
    );
    assert.ok(cellGeom);
    assert.equal(cellGeom.resolvedLocation, "cell");
    const cellScalars = cellGeom.geometry.userData.vertexScalars as Float32Array;
    assert.equal(cellScalars.length, 6);
    // Triangle 0 (verts 0,1,2) must all have exact value 10; Triangle 1 (verts 3,4,5) must all have exact value 90
    assert.deepEqual(Array.from(cellScalars), [10, 10, 10, 90, 90, 90]);

    const colAttr = cellGeom.geometry.getAttribute("color") as THREE.BufferAttribute;
    assert.notDeepEqual(
      [colAttr.getX(0), colAttr.getY(0), colAttr.getZ(0)],
      [colAttr.getX(3), colAttr.getY(3), colAttr.getZ(3)],
      "Adjacent cells with different CellData values must keep distinct unaveraged colors",
    );

    // Explicit dataLocation="point" averages CellData onto shared vertices (shared verts 1 & 2 = (10+90)/2 = 50)
    // Connectivity is [0,1,2, 1,3,2] -> [10, 50, 50, 50, 90, 50]
    const ptGeom = parseVtkXmlGeometry(
      buf,
      "ElementStress",
      false,
      false,
      0,
      false,
      undefined,
      null,
      "turbo",
      false,
      undefined,
      undefined,
      36,
      "point",
    );
    assert.ok(ptGeom);
    assert.equal(ptGeom.resolvedLocation, "point");
    const ptScalars = ptGeom.geometry.userData.vertexScalars as Float32Array;
    assert.deepEqual(Array.from(ptScalars), [10, 50, 50, 50, 90, 50]);
  });

  it("computes min/max extrema, discrete contourBands quantization, field diff (A - B), and CSV probe export", () => {
    const mkMesh = (temps: number[]) =>
      encodeXml(`<?xml version="1.0"?>
<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian">
  <PolyData>
    <Piece NumberOfPoints="4" NumberOfPolys="2">
      <PointData Scalars="Temperature">
        <DataArray type="Float32" Name="Temperature" Units="K" format="ascii">${temps.join(" ")}</DataArray>
      </PointData>
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">0 0 0 1 0 0 1 1 0 0 1 0</DataArray>
      </Points>
      <Polys>
        <DataArray type="Int32" Name="connectivity" format="ascii">0 1 2 0 2 3</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">3 6</DataArray>
      </Polys>
    </Piece>
  </PolyData>
</VTKFile>`);

    const bufA = mkMesh([300, 310, 350, 320]);
    const bufB = mkMesh([300, 305, 340, 325]);

    // Min/Max extrema and contourBands=4
    assert.equal(quantizeContourBand(0.12, 4), 0);
    assert.equal(quantizeContourBand(0.88, 4), 1);
    const parsedBands = parseVtkXmlGeometry(
      bufA,
      "Temperature",
      false,
      false,
      0,
      false,
      undefined,
      null,
      "viridis",
      false,
      undefined,
      undefined,
      36,
      "auto",
      4,
    );
    assert.ok(parsedBands);
    assert.deepEqual(parsedBands.minExtremum, { pos: [0, 0, 0], value: 300 });
    assert.deepEqual(parsedBands.maxExtremum, { pos: [1, 1, 0], value: 350 });
    assert.equal(parsedBands.unit, "K");

    const mat = createMetallicCaeMaterial(null, { contourBands: 5 });
    const uniforms = mat.userData.caeUniforms as MetallicCaeUniforms;
    assert.equal(uniforms.uContourBands.value, 5);
    mat.dispose();

    // Field diff A - B: diffs = [0, 5, 10, -5]
    const diff = computeVtkFieldDiff(bufA, bufB, "Temperature");
    assert.equal(diff.topologyMatches, true);
    assert.equal(diff.diffFieldName, "Diff (Temperature)");
    assert.equal(diff.validCount, 4);
    assert.equal(diff.minDiff, -5);
    assert.equal(diff.maxDiff, 10);
    assert.ok(Math.abs(diff.l2Diff - Math.sqrt(150)) < 1e-5);
    assert.ok(Math.abs(diff.rmsDiff - Math.sqrt(150 / 4)) < 1e-5);
    assert.ok(diff.vtkBuffer, "Expected output VTK PolyData buffer for matching topology");

    const parsedDiff = parseVtkXmlGeometry(diff.vtkBuffer, diff.diffFieldName);
    assert.ok(parsedDiff?.hasScalarField);
    assert.equal(parsedDiff.minExtremum?.value, -5);
    assert.equal(parsedDiff.maxExtremum?.value, 10);

    // Topology mismatch returns null buffer
    const mismatchBuf = encodeXml(`<?xml version="1.0"?>
<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian">
  <PolyData>
    <Piece NumberOfPoints="3" NumberOfPolys="1">
      <PointData Scalars="Temperature">
        <DataArray type="Float32" Name="Temperature" format="ascii">300 310 320</DataArray>
      </PointData>
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">0 0 0 1 0 0 0 1 0</DataArray>
      </Points>
      <Polys>
        <DataArray type="Int32" Name="connectivity" format="ascii">0 1 2</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">3</DataArray>
      </Polys>
    </Piece>
  </PolyData>
</VTKFile>`);
    const mismatchDiff = computeVtkFieldDiff(bufA, mismatchBuf, "Temperature");
    assert.equal(mismatchDiff.topologyMatches, false);
    assert.equal(mismatchDiff.vtkBuffer, null);

    // CSV probe export
    const probes: VtkProbePoint[] = [
      { point: [0.5, 1.25, -0.5], scalarName: "Temperature", value: 342.5, unit: "K", screenX: 100, screenY: 200 },
      { point: [1, 2, 3], scalarName: "Stress, Von Mises", value: 120.25, unit: "MPa", screenX: 120, screenY: 220 },
    ];
    const csv = exportProbesToCsv(probes);
    assert.equal(
      csv,
      [
        "index,x,y,z,field,value,unit",
        "0,0.5,1.25,-0.5,Temperature,342.5,K",
        '1,1,2,3,"Stress, Von Mises",120.25,MPa',
      ].join("\n"),
    );
  });
});
