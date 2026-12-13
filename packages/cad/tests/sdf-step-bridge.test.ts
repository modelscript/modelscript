// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BidirectionalCadSession, CadCommandBus, createSdfKernel } from "../src/index.js";

const ANALYTIC_BRACKET = `// Analytic bracket with linear pattern
param width = 20;
param depth = 12;
param thick = 4;
param holeR = 1.5;

feature plate = box(width, depth, thick);
feature holes = pattern_linear(3, 5, 0, 0) { cylinder(holeR, 8) at(-5, 0, 0) };
feature part = subtract(plate, holes);
`;

const HYBRID_GYROID_PART = `// Organic smooth-blended gyroid part
param blendK = 0.8;

feature body = smooth_union(box(12, 12, 6), cylinder(3, 10), blendK);
feature lattice = gyroid(0.6, 0.25);
feature part = intersect(body, lattice);
`;

describe("Analytic B-Rep STEP Export & Hybrid SDF STL Export Bridge", () => {
  it("drags an analytic bracket in 3D and exports exact ISO-10303-21 STEP AP242", async () => {
    const b = await createSdfKernel();
    const bus = new CadCommandBus(new BidirectionalCadSession(b, ANALYTIC_BRACKET));

    const drag = bus.execute({
      id: "cad.drag_surface",
      pickPoint: [10, 0, 0],
      targetPoint: [13, 0, 0],
    });
    assert.equal(drag.id, "cad.drag_surface");
    assert.equal(drag.result.applied, true);
    assert.ok(Math.abs(drag.result.updatedParams["width"]! - 26) < 1e-5);

    const stepRes = bus.execute({ id: "cad.export_step", productName: "bracket_v2" });
    assert.equal(stepRes.id, "cad.export_step");
    assert.equal(stepRes.step.ok, true);
    assert.equal(stepRes.step.track, "analytic_brep");
    assert.deepEqual(stepRes.step.nonAnalyticFeatures, []);
    assert.ok(stepRes.step.entityCount > 10);
    assert.ok(stepRes.step.stepText);
    assert.match(stepRes.step.stepText, /ISO-10303-21;/);
    assert.match(stepRes.step.stepText, /END-ISO-10303-21;/);
    assert.match(stepRes.step.stepText, /(ADVANCED_BREP_SHAPE_REPRESENTATION|MANIFOLD_SOLID_BREP)/);
  });

  it("detects hybrid_sdf track on smooth/gyroid models and exports watertight Dual-Contour STL", async () => {
    const b = await createSdfKernel();
    const bus = new CadCommandBus(new BidirectionalCadSession(b, HYBRID_GYROID_PART));

    const stepRes = bus.execute({ id: "cad.export_step" });
    assert.equal(stepRes.id, "cad.export_step");
    assert.equal(stepRes.step.ok, false);
    assert.equal(stepRes.step.track, "hybrid_sdf");
    assert.ok(stepRes.step.nonAnalyticFeatures.includes("body"));
    assert.ok(stepRes.step.nonAnalyticFeatures.includes("lattice"));

    const stlRes = bus.execute({
      id: "cad.export_stl",
      min: [-8, -8, -6],
      max: [8, 8, 6],
      depth: 4,
      name: "gyroid_part",
    });
    assert.equal(stlRes.id, "cad.export_stl");
    assert.ok(stlRes.stl.stats.triangleCount > 0);
    assert.match(stlRes.stl.stlText, /^solid gyroid_part/);
    assert.match(stlRes.stl.stlText.trim(), /endsolid gyroid_part$/);
  });
});
