// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeAngleMeasurement, computeDistanceMeasurement } from "../src/CadMeasureOverlay";

describe("@modelscript/cad-viewer CadMeasureOverlay math helpers", () => {
  it("computes Euclidean distance, axis deltas, midpoint, and unit scaling for a 3-4-5 triangle", () => {
    const res = computeDistanceMeasurement([1, 2, 3], [4, 6, 3]);
    assert.ok(Math.abs(res.distance - 5) < 1e-12);
    assert.equal(res.dx, 3);
    assert.equal(res.dy, 4);
    assert.equal(res.dz, 0);
    assert.deepEqual(res.midpoint, [2.5, 4, 3]);

    // Scale meters to millimeters (unitScale = 1000) while keeping world-space midpoint
    const scaled = computeDistanceMeasurement([0, 0, 0], [0.003, -0.004, 0.012], 1000);
    assert.ok(Math.abs(scaled.distance - 13) < 1e-9);
    assert.ok(Math.abs(scaled.dx - 3) < 1e-9);
    assert.ok(Math.abs(scaled.dy - 4) < 1e-9);
    assert.ok(Math.abs(scaled.dz - 12) < 1e-9);
    assert.deepEqual(scaled.midpoint, [0.0015, -0.002, 0.006]);
  });

  it("computes 3-point interior angles (90°, 60°, 180°) and guards degenerate zero-length legs", () => {
    const rightAngle = computeAngleMeasurement([1, 0, 0], [0, 0, 0], [0, 1, 0]);
    assert.ok(Math.abs(rightAngle.angleDeg - 90) < 1e-9);
    assert.ok(Math.abs(rightAngle.angleRad - Math.PI / 2) < 1e-12);

    const equilateral = computeAngleMeasurement([2, 0, 0], [0, 0, 0], [1, Math.sqrt(3), 0]);
    assert.ok(Math.abs(equilateral.angleDeg - 60) < 1e-9);
    assert.ok(Math.abs(equilateral.angleRad - Math.PI / 3) < 1e-12);

    const straight = computeAngleMeasurement([-5, 2, 1], [0, 2, 1], [5, 2, 1]);
    assert.ok(Math.abs(straight.angleDeg - 180) < 1e-9);
    assert.ok(Math.abs(straight.angleRad - Math.PI) < 1e-12);

    // Zero-length first leg
    const degen1 = computeAngleMeasurement([1, 2, 3], [1, 2, 3], [4, 5, 6]);
    assert.equal(degen1.angleDeg, 0);
    assert.equal(degen1.angleRad, 0);

    // Zero-length second leg
    const degen2 = computeAngleMeasurement([4, 5, 6], [1, 2, 3], [1, 2, 3]);
    assert.equal(degen2.angleDeg, 0);
    assert.equal(degen2.angleRad, 0);
  });
});
