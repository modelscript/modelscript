// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { extractCfdSlicingProperties, parseSu2Mesh2D, solve2DEulerMesh } from "../src/index.js";

describe("2D Unstructured Compressible Inviscid Euler FVM Solver", () => {
  it("parses NDIME=2 SU2 meshes and rejects NDIME=3 meshes", () => {
    const su2_2d = `
NDIME= 2
NELEM= 2
5 0 1 2 0
9 1 3 4 2 1
NPOIN= 5
0.0 0.0 0
1.0 0.0 1
0.0 1.0 2
2.0 0.0 3
2.0 1.0 4
NMARK= 2
MARKER_TAG= airfoil
MARKER_ELEMS= 1
3 0 1
MARKER_TAG= farfield
MARKER_ELEMS= 1
3 3 4
`;
    const m2 = parseSu2Mesh2D(su2_2d);
    assert.ok(m2);
    assert.strictEqual(m2.npoin, 5);
    assert.strictEqual(m2.ntris, 3); // 1 tri + 1 quad split into 2 tris
    assert.strictEqual(m2.markers.get("airfoil")?.length, 2);
    assert.strictEqual(m2.markers.get("farfield")?.length, 2);

    const su2_3d = `
NDIME= 3
NPOIN= 4
0 0 0
1 0 0
0 1 0
0 0 1
NELEM= 1
10 0 1 2 3
`;
    assert.strictEqual(parseSu2Mesh2D(su2_3d), null);
  });

  it("solves cached NACA0012 transonic Euler case (M=0.8, AoA=1.25 deg) with SU2 reference parity and zero-AoA symmetry", () => {
    const meshCandidates = [
      path.resolve(process.cwd(), "../../.cache/golden-io/cfd/mesh_NACA0012_inv.su2"),
      path.resolve(process.cwd(), ".cache/golden-io/cfd/mesh_NACA0012_inv.su2"),
    ];
    const cfgCandidates = [
      path.resolve(process.cwd(), "../../.cache/golden-io/cfd/inv_NACA0012.cfg"),
      path.resolve(process.cwd(), ".cache/golden-io/cfd/inv_NACA0012.cfg"),
    ];
    const meshPath = meshCandidates.find((p) => fs.existsSync(p));
    const cfgPath = cfgCandidates.find((p) => fs.existsSync(p));
    if (!meshPath || !cfgPath) return;

    const meshText = fs.readFileSync(meshPath, "utf8");
    const cfgText = fs.readFileSync(cfgPath, "utf8");
    const mesh2d = parseSu2Mesh2D(meshText);
    assert.ok(mesh2d);
    assert.strictEqual(mesh2d.npoin, 5233);
    assert.strictEqual(mesh2d.ntris, 10216);

    // 1. Symmetric NACA0012 at AoA = 0 deg, subsonic M = 0.5 must yield ~0 lift and low subsonic drag
    const symRes = solve2DEulerMesh({
      mesh: mesh2d,
      machNumber: 0.5,
      aoaDeg: 0.0,
      freestreamPressure: 101325.0,
      freestreamDensity: 1.225,
      wallMarkers: ["airfoil"],
      farfieldMarkers: ["farfield"],
      maxIterations: 1000,
    });
    assert.strictEqual(
      symRes.converged,
      true,
      `Expected symmetry case to converge: iters=${symRes.iterations}, finalLogRes=${symRes.finalLogResidual}, cl=${symRes.cl}, cd=${symRes.cd}`,
    );
    assert.ok(Math.abs(symRes.cl) < 2e-3, `Expected near-zero lift at AoA=0, got CL=${symRes.cl}`);
    assert.ok(symRes.maxMachNumber < 0.85, `Expected subsonic flow at M=0.5, got maxMach=${symRes.maxMachNumber}`);

    // 2. Transonic M = 0.8, AoA = 1.25 deg via extractCfdSlicingProperties
    const props = extractCfdSlicingProperties(cfgText, { meshText });
    assert.strictEqual(props.converged, true);
    assert.ok(props.cl !== undefined);
    const clRelErr = Math.abs(props.cl - 0.3516) / 0.3516;
    const cdRelErr = Math.abs(props.cd - 0.0226) / 0.0226;
    assert.ok(clRelErr < 0.05, `Expected CL within 5% of 0.3516, got ${props.cl} (err=${clRelErr})`);
    assert.ok(cdRelErr < 0.1, `Expected CD within 10% of 0.0226, got ${props.cd} (err=${cdRelErr})`);
    assert.ok(
      props.maxMachNumber !== undefined && props.maxMachNumber > 1.2,
      `Expected supersonic shock pocket (M_max > 1.2), got ${props.maxMachNumber}`,
    );
    assert.ok(
      props.residualHistory && props.residualHistory[props.residualHistory.length - 1]! <= -4.5,
      `Expected >= 4.5 orders residual drop, got ${props.residualHistory?.[props.residualHistory.length - 1]}`,
    );
    assert.ok(props.cellMachNumbers && props.cellMachNumbers.length === 200);
    assert.ok(props.cellPressuresPa && props.cellPressuresPa.length === 200);
  });
});
