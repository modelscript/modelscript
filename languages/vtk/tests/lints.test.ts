// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { VtkErrorCode, lintVtk } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/vtk — Domain Validation & Lints", () => {
  it("produces zero errors or warnings on both valid example files", () => {
    const plate = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");
    const grid = fs.readFileSync(path.join(EXAMPLES_DIR, "02-uniform-grid", "grid.vtk"), "utf-8");

    assert.equal(lintVtk(plate).length, 0);
    assert.equal(lintVtk(grid).length, 0);
  });

  it("reports VTK1002 and VTK2002 on missing header and dataset", () => {
    const diags = lintVtk("Just some random text\nwithout vtk header\n");
    assert.ok(diags.some((d) => d.id === VtkErrorCode.MISSING_HEADER.id));
    assert.ok(diags.some((d) => d.id === VtkErrorCode.MISSING_DATASET.id));
  });

  it("reports VTK2001 duplicate field, VTK3001 count mismatch, VTK3002 index bounds, and VTK4001 missing lookup table", () => {
    const badVtk = `# vtk DataFile Version 3.0
Bad Mesh
ASCII
DATASET POLYDATA
POINTS 2 float
0.0 0.0 0.0
1.0 0.0 0.0
POLYGONS 1 4
3 0 1 9
POINT_DATA 3
SCALARS temp float 1
10.0 20.0
SCALARS temp float 1
LOOKUP_TABLE default
30.0 40.0 50.0
`;
    const diags = lintVtk(badVtk);
    assert.ok(
      diags.some((d) => d.id === VtkErrorCode.DUPLICATE_FIELD.id),
      "Expected VTK2001 duplicate field diagnostic",
    );
    assert.ok(
      diags.some((d) => d.id === VtkErrorCode.COUNT_MISMATCH.id),
      "Expected VTK3001 count mismatch diagnostic",
    );
    assert.ok(
      diags.some((d) => d.id === VtkErrorCode.INVALID_CELL_INDEX.id),
      "Expected VTK3002 out-of-bounds cell index diagnostic",
    );
    assert.ok(
      diags.some((d) => d.id === VtkErrorCode.MISSING_LOOKUP_TABLE.id),
      "Expected VTK4001 missing lookup table warning",
    );
  });
});
