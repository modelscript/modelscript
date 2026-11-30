// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  accumulateWheelZoomLog,
  computeZoomedDistance,
  normalizeWheelDeltaY,
  stepSmoothZoomLog,
} from "../src/smooth-wheel-zoom";

describe("@modelscript/cad-viewer smooth-wheel-zoom", () => {
  it("normalizes wheel deltas across pixel, line, page, and trackpad pinch modes", () => {
    assert.equal(normalizeWheelDeltaY(0, 0), 0);
    assert.equal(normalizeWheelDeltaY(Number.NaN, 0), 0);
    assert.equal(normalizeWheelDeltaY(100, 0), 100);
    assert.equal(normalizeWheelDeltaY(-3, 1), -96);
    assert.equal(normalizeWheelDeltaY(1, 2), 300); // clamped from 400
    assert.equal(normalizeWheelDeltaY(-10, 0, true), -25); // trackpad pinch boost
    assert.equal(normalizeWheelDeltaY(-999, 0), -300);
  });

  it("accumulates responsive zoom (~2x within 3 mouse-wheel notches) and clamps runaway flicks", () => {
    let pending = 0;
    for (let i = 0; i < 3; i++) {
      pending = accumulateWheelZoomLog(pending, normalizeWheelDeltaY(-100, 0));
    }
    const factorAfter3Notches = Math.exp(pending);
    // 3 notches zooms in to ~49% of initial distance (~2x zoom), vs OrbitControls' ~86%
    assert.ok(factorAfter3Notches < 0.55 && factorAfter3Notches > 0.4, `got ${factorAfter3Notches}`);

    // Clamps extreme rapid scrolling
    let extreme = 0;
    for (let i = 0; i < 100; i++) {
      extreme = accumulateWheelZoomLog(extreme, -300);
    }
    assert.equal(extreme, -3.5);
  });

  it("damps smoothly across frames and converges frame-rate-independently", () => {
    const startLog = accumulateWheelZoomLog(0, -100);

    // Simulate 0.25s at 60Hz vs 120Hz — both should converge to nearly the same distance
    let rem60 = startLog;
    let dist60 = 100;
    for (let i = 0; i < 15; i++) {
      const { stepLog, remainingLog } = stepSmoothZoomLog(rem60, 1 / 60);
      dist60 = computeZoomedDistance(dist60, stepLog, 0.1, 1000);
      rem60 = remainingLog;
    }

    let rem120 = startLog;
    let dist120 = 100;
    for (let i = 0; i < 30; i++) {
      const { stepLog, remainingLog } = stepSmoothZoomLog(rem120, 1 / 120);
      dist120 = computeZoomedDistance(dist120, stepLog, 0.1, 1000);
      rem120 = remainingLog;
    }

    assert.ok(Math.abs(dist60 - dist120) < 0.05, `60Hz=${dist60} vs 120Hz=${dist120}`);
    // First frame applies a smooth fraction, not a full snap
    const first = stepSmoothZoomLog(startLog, 1 / 60);
    assert.ok(Math.abs(first.stepLog) < Math.abs(startLog) * 0.4);
    assert.ok(Math.abs(first.remainingLog) > Math.abs(startLog) * 0.6);

    // Eventually snaps cleanly to 0
    let rem = startLog;
    let frames = 0;
    while (rem !== 0 && frames < 200) {
      rem = stepSmoothZoomLog(rem, 1 / 60).remainingLog;
      frames++;
    }
    assert.equal(rem, 0);
    assert.ok(frames > 5 && frames < 100, `converged in ${frames} frames`);
  });

  it("clamps zoomed distance to [minDist, maxDist]", () => {
    assert.equal(computeZoomedDistance(10, -5, 1, 100), 1);
    assert.equal(computeZoomedDistance(10, 5, 1, 100), 100);
    assert.ok(Math.abs(computeZoomedDistance(10, 0, 1, 100) - 10) < 1e-12);
  });
});
