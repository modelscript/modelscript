// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IncrementalCadGraph, createSdfKernel, solveSketchWasm, type DualContourMeshResult } from "../src/index.js";

function computeMeshMetrics(mesh: DualContourMeshResult): {
  signedVolume: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
} {
  const { vertices, indices } = mesh;
  let signedVol6 = 0;
  const directedCounts = new Map<string, number>();

  const triCount = Math.floor(indices.length / 3);
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3]!;
    const b = indices[t * 3 + 1]!;
    const c = indices[t * 3 + 2]!;

    const ax = vertices[a * 3]!;
    const ay = vertices[a * 3 + 1]!;
    const az = vertices[a * 3 + 2]!;
    const bx = vertices[b * 3]!;
    const by = vertices[b * 3 + 1]!;
    const bz = vertices[b * 3 + 2]!;
    const cx = vertices[c * 3]!;
    const cy = vertices[c * 3 + 1]!;
    const cz = vertices[c * 3 + 2]!;

    signedVol6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);

    const edges: Array<[number, number]> = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (const [u, v] of edges) {
      const k = `${u}:${v}`;
      directedCounts.set(k, (directedCounts.get(k) ?? 0) + 1);
    }
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  for (const [key, count] of directedCounts) {
    if (count !== 1) nonManifoldEdges++;
    const [u, v] = key.split(":");
    const rev = `${v}:${u}`;
    if ((directedCounts.get(rev) ?? 0) !== 1) {
      boundaryEdges++;
    }
  }

  return {
    signedVolume: signedVol6 / 6,
    boundaryEdges,
    nonManifoldEdges,
  };
}

describe("In-WASM 2D GCS Solver, Extrude/Revolve Profiles & Incremental Feature DAG", () => {
  it("solves a well-constrained 2D triangle with perpendicular, equal_length, and midpoint constraints", async () => {
    const b = await createSdfKernel();
    const res = solveSketchWasm(b, {
      points: [
        { id: "p0", x: 0, y: 0, fixed: true },
        { id: "p1", x: 5.5, y: 0.4 },
        { id: "p2", x: 0.3, y: 5.2 },
        { id: "mid", x: 2.0, y: 2.0 },
      ],
      constraints: [
        { kind: "horizontal", line: ["p0", "p1"] },
        { kind: "perpendicular", lineA: ["p0", "p1"], lineB: ["p0", "p2"] },
        { kind: "distance", pointA: "p0", pointB: "p1", value: 6 },
        { kind: "equal_length", lineA: ["p0", "p1"], lineB: ["p0", "p2"] },
        { kind: "midpoint", pointId: "mid", line: ["p1", "p2"] },
      ],
    });

    assert.equal(res.converged, true);
    assert.equal(res.status, "well_constrained");
    assert.equal(res.dof, 0);
    assert.ok(res.residual < 1e-8);
    assert.ok(Math.abs(res.points["p1"]!.x - 6) < 1e-7);
    assert.ok(Math.abs(res.points["p1"]!.y - 0) < 1e-7);
    assert.ok(Math.abs(res.points["p2"]!.x - 0) < 1e-7);
    assert.ok(Math.abs(res.points["p2"]!.y - 6) < 1e-7);
    assert.ok(Math.abs(res.points["mid"]!.x - 3) < 1e-7);
    assert.ok(Math.abs(res.points["mid"]!.y - 3) < 1e-7);
  });

  it("reports under_constrained DOF and inconsistent constraint conflicts accurately", async () => {
    const b = await createSdfKernel();

    const under = solveSketchWasm(b, {
      points: [
        { id: "a", x: 0, y: 0, fixed: true },
        { id: "b", x: 4, y: 1 },
      ],
      constraints: [{ kind: "horizontal", line: ["a", "b"] }],
    });
    assert.equal(under.converged, true);
    assert.equal(under.status, "under_constrained");
    assert.equal(under.dof, 1);

    const inconsistent = solveSketchWasm(b, {
      points: [
        { id: "a", x: 0, y: 0, fixed: true },
        { id: "b", x: 5, y: 0, fixed: true },
        { id: "c", x: 2.5, y: 1 },
      ],
      constraints: [
        { kind: "distance", pointA: "a", pointB: "c", value: 1 },
        { kind: "distance", pointA: "b", pointB: "c", value: 1 },
      ],
    });
    assert.equal(inconsistent.converged, false);
    assert.equal(inconsistent.status, "inconsistent");
    assert.ok(inconsistent.residual > 0.5);
  });

  it("solves tangent line-to-circle constraints in WASM", async () => {
    const b = await createSdfKernel();
    const res = solveSketchWasm(b, {
      points: [
        { id: "a", x: 0, y: 0, fixed: true },
        { id: "b", x: 10, y: 0, fixed: true },
        { id: "c", x: 4, y: 5.5 },
      ],
      circles: [{ id: "circ", centerId: "c", radius: 3, fixedRadius: true }],
      constraints: [
        { kind: "horizontal_distance", pointA: "a", pointB: "c", value: 4 },
        { kind: "tangent_line_circle", line: ["a", "b"], circleId: "circ" },
      ],
    });

    assert.equal(res.converged, true);
    assert.equal(res.status, "well_constrained");
    assert.ok(Math.abs(res.points["c"]!.x - 4) < 1e-7);
    assert.ok(Math.abs(Math.abs(res.points["c"]!.y) - 3) < 1e-7);
  });

  it("solves a constrained L-bracket sketch, extrudes it into an exact SDF, and extracts a watertight mesh", async () => {
    const b = await createSdfKernel();
    const sketch = solveSketchWasm(b, {
      points: [
        { id: "p0", x: -4, y: -4, fixed: true },
        { id: "p1", x: 3.8, y: -3.7 },
        { id: "p2", x: 4.1, y: -1.1 },
        { id: "p3", x: -1.2, y: -1.2 },
        { id: "p4", x: -0.9, y: 4.2 },
        { id: "p5", x: -4.2, y: 4.0 },
      ],
      constraints: [
        { kind: "horizontal", line: ["p0", "p1"] },
        { kind: "vertical", line: ["p1", "p2"] },
        { kind: "horizontal", line: ["p2", "p3"] },
        { kind: "vertical", line: ["p3", "p4"] },
        { kind: "horizontal", line: ["p4", "p5"] },
        { kind: "vertical", line: ["p5", "p0"] },
        { kind: "horizontal_distance", pointA: "p0", pointB: "p1", value: 8 },
        { kind: "vertical_distance", pointA: "p0", pointB: "p5", value: 8 },
        { kind: "vertical_distance", pointA: "p1", pointB: "p2", value: 3 },
        { kind: "horizontal_distance", pointA: "p5", pointB: "p4", value: 3 },
      ],
    });

    assert.equal(sketch.converged, true);
    assert.equal(sketch.status, "well_constrained");

    const poly: Array<[number, number]> = ["p0", "p1", "p2", "p3", "p4", "p5"].map((id) => [
      sketch.points[id]!.x,
      sketch.points[id]!.y,
    ]);
    const height = 4;
    const solid = b.extrudePolygon2D(poly, height, 555);

    // Inside horizontal arm: (-2, -2.5, 0) -> inside; inside pocket cutout: (2, 2, 0) -> outside
    assert.ok(b.eval(solid, [-2, -2.5, 0]) < -0.5, "inside L-bracket arm");
    assert.ok(b.eval(solid, [2, 2, 0]) > 2.5, "inside concave pocket cutout (outside solid)");
    assert.ok(Math.abs(b.eval(solid, [0, -4, 0])) < 1e-9, "on bottom edge");

    const mesh = b.extractDualContourMesh(solid, [-6, -6, -4], [6, 6, 4], 5);
    const metrics = computeMeshMetrics(mesh);
    assert.equal(metrics.boundaryEdges, 0, "extruded L-bracket mesh must be watertight");
    assert.equal(metrics.nonManifoldEdges, 0, "extruded L-bracket mesh must be 2-manifold");

    // Area of 8x8 minus 5x5 cutout = 64 - 25 = 39; volume = 39 * 4 = 156
    const expectedVol = (8 * 8 - 5 * 5) * height;
    const relErr = Math.abs(metrics.signedVolume - expectedVol) / expectedVol;
    assert.ok(relErr < 0.02, `expected L-bracket volume ~${expectedVol}, got ${metrics.signedVolume}`);
  });

  it("revolves a 2D profile around Z and matches Pappus centroid volume", async () => {
    const b = await createSdfKernel();
    const ring = b.revolvePolygon2D(
      [
        [4, -1],
        [6, -1],
        [6, 1],
        [4, 1],
      ],
      777,
    );

    assert.ok(Math.abs(b.eval(ring, [5, 0, 0]) + 1) < 1e-9, "ring cross-section center");
    assert.ok(Math.abs(b.eval(ring, [6, 0, 0])) < 1e-9, "ring outer radius");
    assert.ok(Math.abs(b.eval(ring, [0, 4, 0])) < 1e-9, "ring inner radius");

    const mesh = b.extractDualContourMesh(ring, [-8, -8, -3], [8, 8, 3], 5);
    const metrics = computeMeshMetrics(mesh);
    assert.equal(metrics.boundaryEdges, 0, "revolved ring must be watertight");

    const expectedVol = 2 * Math.PI * 5 * (2 * 2);
    const relErr = Math.abs(metrics.signedVolume - expectedVol) / expectedVol;
    assert.ok(relErr < 0.02, `expected revolved volume ~${expectedVol.toFixed(2)}, got ${metrics.signedVolume}`);
  });

  it("memoizes sketches, skips tape rebuilds on param-only edits, and supports dragSurface in IncrementalCadGraph", async () => {
    const b = await createSdfKernel();
    const graph = new IncrementalCadGraph(b);

    graph.setParam("width", 12);
    graph.setParam("holeR", 2);

    graph.addSketchFeature("base_sketch", [], (p) => ({
      points: [
        { id: "a", x: 0, y: 0, fixed: true },
        { id: "b", x: p["width"]! - 0.3, y: 0.2 },
        { id: "c", x: p["width"]! + 0.1, y: 6.2 },
        { id: "d", x: -0.2, y: 5.8 },
      ],
      constraints: [
        { kind: "horizontal", line: ["a", "b"] },
        { kind: "vertical", line: ["b", "c"] },
        { kind: "horizontal", line: ["c", "d"] },
        { kind: "vertical", line: ["d", "a"] },
        { kind: "horizontal_distance", pointA: "a", pointB: "b", value: p["width"]! },
        { kind: "vertical_distance", pointA: "a", pointB: "d", value: 6 },
      ],
    }));

    graph.addGeometryFeature("part", ["base_sketch"], 901, (ctx) => {
      const sk = ctx.sketch("base_sketch");
      const poly: Array<[number, number]> = ["a", "b", "c", "d"].map((id) => [sk.points[id]!.x, sk.points[id]!.y]);
      const body = ctx.builder.extrudePolygon2D(poly, 4, 901);
      const hole = ctx.builder.cylinder(ctx.param("holeR"), 8, 902, ctx.builder.translateCoords(4, 3, 0));
      return ctx.builder.subtract(body, hole);
    });

    // 1. Cold evaluation
    const e1 = graph.evaluate("part");
    assert.equal(e1.stats.sketchRecomputes, 1);
    assert.equal(e1.stats.sketchCacheHits, 0);
    assert.equal(e1.stats.tapeRebuilt, true);

    // 2. Downstream parameter-only change (`holeR`): sketch is a cache hit AND tape is updated in-place
    graph.setParam("holeR", 3);
    const e2 = graph.evaluate("part");
    assert.equal(e2.stats.sketchRecomputes, 0);
    assert.equal(e2.stats.sketchCacheHits, 1);
    assert.equal(e2.stats.tapeRebuilt, false);
    assert.ok(Math.abs(b.eval(e2.rootNode, [7, 3, 0])) < 1e-9, "cylinder hole wall moved to r=3 at x=4+3=7");

    // 3. Upstream sketch parameter change (`width`): sketch recomputes and tape rebuilds
    graph.setParam("width", 16);
    const e3 = graph.evaluate("part");
    assert.equal(e3.stats.sketchRecomputes, 1);
    assert.equal(e3.stats.sketchCacheHits, 0);
    assert.equal(e3.stats.tapeRebuilt, true);
    assert.ok(Math.abs(b.eval(e3.rootNode, [16, 3, 0])) < 1e-9, "right wall moved to x=16");

    // 4. Bidirectional drag on the cylindrical bore wall from r=3 -> r=3.5
    const drag = graph.dragSurface("part", [7.5, 3, 0], { unlockedParams: ["holeR"], tolerance: 1e-7 });
    assert.equal(drag.dragResult.converged, true);
    assert.ok(Math.abs(graph.getParam("holeR") - 3.5) < 1e-6);
  });
});
