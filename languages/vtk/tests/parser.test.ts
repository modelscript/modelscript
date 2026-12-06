// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseVtk } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/vtk — Cleanroom Legacy ASCII VTK Parser", () => {
  it("parses 01-quad-plate/plate.vtk POLYDATA mesh and scalar field", () => {
    const text = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");
    const prog = parseVtk(text, "plate.vtk");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.version, "3.0");
    assert.equal(prog.title, "2D Quad Plate Mesh");
    assert.equal(prog.format, "ASCII");
    assert.equal(prog.datasetType, "POLYDATA");
    assert.equal(prog.pointCount, 4);
    assert.equal(prog.points.length, 4);
    assert.deepEqual(prog.points[2], { x: 1.0, y: 1.0, z: 0.0 });
    assert.equal(prog.cellCount, 1);
    assert.equal(prog.cellGroups.length, 1);
    assert.equal(prog.cellGroups[0]?.keyword, "POLYGONS");
    assert.deepEqual(prog.cellGroups[0]?.cells[0], [0, 1, 2, 3]);
    assert.equal(prog.pointDataCount, 4);
    assert.equal(prog.scalars.length, 1);
    assert.equal(prog.scalars[0]?.name, "temperature");
    assert.equal(prog.scalars[0]?.lookupTable, "default");
    assert.deepEqual(prog.scalars[0]?.values, [300.0, 310.0, 320.0, 305.0]);
  });

  it("parses 02-uniform-grid/grid.vtk STRUCTURED_POINTS mesh and pressure scalars", () => {
    const text = fs.readFileSync(path.join(EXAMPLES_DIR, "02-uniform-grid", "grid.vtk"), "utf-8");
    const prog = parseVtk(text, "grid.vtk");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.version, "2.0");
    assert.equal(prog.title, "Uniform Thermal Grid");
    assert.equal(prog.format, "ASCII");
    assert.equal(prog.datasetType, "STRUCTURED_POINTS");
    assert.deepEqual(prog.dimensions, [2, 2, 2]);
    assert.deepEqual(prog.origin, [0.0, 0.0, 0.0]);
    assert.deepEqual(prog.spacing, [1.0, 1.0, 1.0]);
    assert.equal(prog.pointCount, 8);
    assert.equal(prog.cellCount, 1);
    assert.equal(prog.pointDataCount, 8);
    assert.equal(prog.scalars.length, 1);
    assert.equal(prog.scalars[0]?.name, "pressure");
    assert.equal(prog.scalars[0]?.values.length, 8);
  });

  it("parses UNSTRUCTURED_GRID with CELLS, CELL_TYPES, and VECTORS", () => {
    const text = `# vtk DataFile Version 3.0
Tetra Mesh
ASCII
DATASET UNSTRUCTURED_GRID
POINTS 4 float
0 0 0
1 0 0
0 1 0
0 0 1
CELLS 1 5
4 0 1 2 3
CELL_TYPES 1
10
CELL_DATA 1
VECTORS velocity float
1.5 -2.0 0.5
`;
    const prog = parseVtk(text, "tetra.vtk");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.datasetType, "UNSTRUCTURED_GRID");
    assert.equal(prog.pointCount, 4);
    assert.equal(prog.cellCount, 1);
    assert.deepEqual(prog.cellTypes, [10]);
    assert.equal(prog.vectors.length, 1);
    assert.equal(prog.vectors[0]?.name, "velocity");
    assert.equal(prog.vectors[0]?.location, "CELL_DATA");
    assert.deepEqual(prog.vectors[0]?.values[0], [1.5, -2.0, 0.5]);
  });
});
