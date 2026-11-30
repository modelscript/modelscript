// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractCadComponents, parseSourceCadVariables } from "../src/parse-cad-annotations.js";

describe("parseSourceCadVariables & extractCadComponents", () => {
  it("extracts structured DAE CAD/CADPort annotations and synthesizes Pelagos procedural meshes", () => {
    const daeVars = [
      { name: "housing", cad: 'CAD(uri="modelica://Lib/housing.glb", position={0, 0, 0})' },
      { name: "housing.flange", cad: "CADPort(position={0.1, 0, 0})" },
      { name: "pump", cad: 'CAD(uri="procedural://pelagos-oc8/pump-core", position={0, 0.07, 0})' },
    ];
    const comps = extractCadComponents(daeVars);
    const housing = comps.find((c) => c.name === "housing");
    const pump = comps.find((c) => c.name === "pump");
    assert.ok(housing, "Expected housing component");
    assert.equal(housing.cad.uri, "modelica://Lib/housing.glb");
    assert.equal(housing.ports?.length, 1);
    assert.equal(housing.ports?.[0]?.name, "flange");
    assert.ok(pump?.proceduralMesh && pump.proceduralMesh.vertices.length > 0, "Expected Pelagos procedural mesh");
  });

  it("ignores custom CAD(...) source annotations in parseSourceCadVariables and runs in linear time on KiCad", () => {
    const chunk =
      '  (gr_poly (pts (xy 225.2 129.3) (xy 318.2 201.2)) (stroke (width 0.1) (type solid)) (fill yes) (layer "F.Mask"))\n';
    const largeKicad = `(kicad_pcb (version 20241229)\n${chunk.repeat(4000)}\n  (comment 1 "KiCad CAD annotation reference")\n)`;
    const t0 = performance.now();
    const vars = parseSourceCadVariables(largeKicad);
    const elapsedMs = performance.now() - t0;
    assert.equal(vars.length, 0);
    assert.ok(elapsedMs < 100, `Expected linear-time scan (<100ms), took ${elapsedMs.toFixed(1)}ms`);
  });
});
