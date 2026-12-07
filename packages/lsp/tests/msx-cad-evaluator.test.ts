// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { evaluateModelScriptCadToComponents } from "../src/handlers/msxCadEvaluator.js";

describe("evaluateModelScriptCadToComponents (.msx live CAD evaluator)", () => {
  it("evaluates sketch -> extrude -> fillet -> linearPattern with topology and mesh", async () => {
    const msx = `
let s = sketch(plane: "XY", profile: [[0, 0], [10, 0], [10, 10], [0, 10]]);
let body = extrude(s, depth: 10);
let rounded = fillet(body, radius: 1.0);
let arr = linearPattern(rounded, axis: [1, 0, 0], spacing: 20, count: 3);
return arr;
`;
    const comps = await evaluateModelScriptCadToComponents(msx, { uri: "file:///part.msx" });
    assert.strictEqual(comps.length, 1);
    const comp = comps[0]!;
    assert.strictEqual(comp.name, "arr");
    const mesh = comp.proceduralMesh as {
      vertices: number[];
      indices: number[];
      normals: number[];
      topology?: { faces: unknown[]; edges: unknown[] };
    };
    assert.ok(mesh.vertices.length > 0, "Expected non-empty vertices");
    assert.ok(mesh.indices.length > 0, "Expected non-empty indices");
    assert.ok(mesh.topology && mesh.topology.faces.length > 0, "Expected indexed B-Rep topology faces");
    assert.ok(mesh.topology && mesh.topology.edges.length > 0, "Expected indexed B-Rep topology edges");
  });

  it("supports // @suppress feature skipping and rollbackIndex timeline truncation", async () => {
    const msxFull = `
let s = sketch(plane: "XY", profile: [[0, 0], [10, 0], [10, 10], [0, 10]]);
let body = extrude(s, depth: 10);
let arr = linearPattern(body, axis: [1, 0, 0], spacing: 20, count: 3);
return arr;
`;
    const fullComps = await evaluateModelScriptCadToComponents(msxFull);
    const fullTriCount = (fullComps[0]!.proceduralMesh as { indices: number[] }).indices.length;

    const msxSuppressed = `
let s = sketch(plane: "XY", profile: [[0, 0], [10, 0], [10, 10], [0, 10]]);
let body = extrude(s, depth: 10);
// @suppress let arr = linearPattern(body, axis: [1, 0, 0], spacing: 20, count: 3);
return arr;
`;
    const suppressedComps = await evaluateModelScriptCadToComponents(msxSuppressed);
    assert.strictEqual(suppressedComps.length, 1);
    const suppressedTriCount = (suppressedComps[0]!.proceduralMesh as { indices: number[] }).indices.length;
    assert.ok(
      suppressedTriCount < fullTriCount,
      `Expected suppressed linearPattern (${suppressedTriCount}) to have fewer triangles than full (${fullTriCount})`,
    );

    const rolledBackComps = await evaluateModelScriptCadToComponents(msxFull, { rollbackIndex: 1 });
    assert.strictEqual(rolledBackComps.length, 1);
    assert.strictEqual(rolledBackComps[0]!.name, "body");
    const rolledTriCount = (rolledBackComps[0]!.proceduralMesh as { indices: number[] }).indices.length;
    assert.ok(
      rolledTriCount < fullTriCount,
      `Expected rollbackIndex=1 (${rolledTriCount}) to stop before linearPattern (${fullTriCount})`,
    );
  });

  it("evaluates Tier 1-3 builtins: hole, mirror, draft, baseFlange, edgeFlange, boundarySurface, thicken", async () => {
    const msx = `
let plate = extrude(sketch(plane: "XY", profile: [[0, 0], [30, 0], [30, 20], [0, 20]]), depth: 8, symmetric: true);
let h = hole(plate, position: [15, 10, 4], diameter: 6, depth: 10, kind: "counterbore");
let m = mirror(h, plane: "YZ");
let d = draft(m, angleDeg: 3);
let base = baseFlange(width: 40, height: 25, thickness: 2);
let fl = edgeFlange(base, side: "north", length: 12);
let surf = boundarySurface([[0, 0, 0], [10, 0, 0]], [[0, 10, 0], [10, 10, 0]], [[0, 0, 0], [0, 10, 0]], [[10, 0, 0], [10, 10, 0]]);
let solidSkin = thicken(surf, thickness: 2);
return d;
`;
    const comps = await evaluateModelScriptCadToComponents(msx, { uri: "file:///tiers.msx" });
    assert.strictEqual(comps.length, 1);
    assert.strictEqual(comps[0]!.name, "d");
    const mesh = comps[0]!.proceduralMesh as {
      vertices: number[];
      indices: number[];
      topology?: { faces: Array<{ provenanceId?: string }> };
    };
    assert.ok(mesh.vertices.length > 0 && mesh.indices.length > 0);
    assert.ok(mesh.topology && mesh.topology.faces.some((f) => typeof f.provenanceId === "string"));
  });
});
