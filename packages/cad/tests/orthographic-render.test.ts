// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { subtract } from "../src/booleans.js";
import { ManifoldWorker } from "../src/manifold-worker.js";
import { analyzeMeshQuality, exportMeshToAsciiStl, renderMeshOrthographicSvg } from "../src/orthographic-render.js";
import { box, cylinder } from "../src/primitives.js";

test("Headless Orthographic CAD Renderer & Mesh Quality Analyzer", async (t) => {
  await t.test("analyzeMeshQuality reports accurate box volume, surface area, AABB, and watertightness", () => {
    const b = box({ width: 10, height: 20, depth: 30 });
    const mesh = ManifoldWorker.evaluateSolid(b);
    const metrics = analyzeMeshQuality(mesh);

    assert.ok(metrics.triangleCount >= 12, "Box should have at least 12 triangles");
    assert.ok(Math.abs(metrics.volume - 6000) < 1e-2, `Expected volume ~6000, got ${metrics.volume}`);
    assert.ok(Math.abs(metrics.surfaceArea - 2200) < 1e-2, `Expected area ~2200, got ${metrics.surfaceArea}`);
    assert.ok(Math.abs(metrics.aabb.size[0] - 10) < 1e-3);
    assert.ok(Math.abs(metrics.aabb.size[1] - 20) < 1e-3);
    assert.ok(Math.abs(metrics.aabb.size[2] - 30) < 1e-3);
    assert.strictEqual(metrics.boundaryEdgeCount, 0);
    assert.strictEqual(metrics.nonManifoldEdgeCount, 0);
    assert.strictEqual(metrics.isWatertight, true);
    assert.strictEqual(metrics.isManifold, true);
  });

  await t.test("renderMeshOrthographicSvg produces 4-view contact sheet and per-view SVGs for boolean solid", () => {
    const plate = box({ width: 40, height: 30, depth: 8 });
    const hole = cylinder({ radius: 5, height: 12, segments: 24 });
    const bracket = subtract(plate, hole);
    const mesh = ManifoldWorker.evaluateSolid(bracket);

    const result = renderMeshOrthographicSvg(mesh, {
      views: ["iso", "front", "top", "right"],
      width: 320,
      height: 240,
      showDimensions: true,
    });

    assert.ok(result.svg.startsWith("<svg "));
    assert.ok(result.svg.includes("ISOMETRIC"));
    assert.ok(result.svg.includes("FRONT (-Y)"));
    assert.ok(result.svg.includes("TOP (+Z)"));
    assert.ok(result.svg.includes("RIGHT (+X)"));
    assert.ok(result.svg.includes("<polygon points="));
    assert.ok(result.svg.includes("AABB:"));
    assert.strictEqual(Object.keys(result.views).length, 4);
    assert.ok(result.views.iso!.includes("<svg "));
    assert.ok(result.metrics.volume > 0);
  });

  await t.test("exportMeshToAsciiStl outputs valid ASCII STL facets", () => {
    const cyl = cylinder({ radius: 4, height: 10, segments: 16 });
    const mesh = ManifoldWorker.evaluateSolid(cyl);
    const stl = exportMeshToAsciiStl(mesh, "pin_test");

    assert.ok(stl.startsWith("solid pin_test\n"));
    assert.ok(stl.includes("facet normal "));
    assert.ok(stl.includes("outer loop"));
    assert.ok(stl.includes("vertex "));
    assert.ok(stl.endsWith("endsolid pin_test"));
  });
});
