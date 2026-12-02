// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { oddTubeToReachabilitySegments, type OddReachabilityTubeStepLike } from "../src/odd-reachability-adapter";

describe("@modelscript/cad-viewer oddReachabilityAdapter", () => {
  it("converts safe, warning, and falsified ODD reachability steps into 3D tube segments", () => {
    const tube: OddReachabilityTubeStepLike[] = [
      // Safe: min margin = 3.5 >= 0.2
      {
        time: 0.0,
        egoX: [0.0, 2.0],
        leadX: [35.0, 38.0],
        egoSpeed: [19.5, 20.5],
        gap: [33.0, 38.0],
        rssMargin: [4.2, 8.0],
        latFrictionMargin: [3.5, 4.1],
      },
      // Warning: min margin = 0.12 in [0, 0.2)
      {
        time: 1.0,
        egoX: [18.0, 22.0],
        leadX: [40.0, 44.0],
        egoSpeed: [18.0, 22.0],
        gap: [18.0, 26.0],
        rssMargin: [0.12, 2.5],
        latFrictionMargin: [1.8, 2.9],
      },
      // Falsified: negative margin (-0.75) from RSS/gap/friction
      {
        time: 2.0,
        egoX: [38.0, 38.1],
        leadX: [37.5, 40.0],
        egoSpeed: [14.0, 14.2],
        gap: [-0.6, 2.0],
        rssMargin: [-0.75, 0.4],
        latFrictionMargin: [0.5, 1.2],
      },
    ];

    const segs = oddTubeToReachabilitySegments(tube);
    assert.equal(segs.length, 3);

    // Step 0 (safe)
    assert.equal(segs[0]?.time, 0.0);
    assert.deepEqual(segs[0]?.center, [1.0, 0, 0.5]);
    assert.deepEqual(segs[0]?.radii, [1.0, 1.75, 0.25]);
    assert.equal(segs[0]?.robustness, 3.5);
    assert.ok((segs[0]?.robustness ?? 0) >= 0.2);

    // Step 1 (warning)
    assert.equal(segs[1]?.time, 1.0);
    assert.deepEqual(segs[1]?.center, [20.0, 0, 0.5]);
    assert.deepEqual(segs[1]?.radii, [2.0, 1.75, 1.0]);
    assert.equal(segs[1]?.robustness, 0.12);
    assert.ok((segs[1]?.robustness ?? -1) >= 0 && (segs[1]?.robustness ?? 1) < 0.2);

    // Step 2 (falsified, clamps rx and rz to 0.25 minimum)
    assert.equal(segs[2]?.time, 2.0);
    assert.ok(Math.abs((segs[2]?.center[0] ?? 0) - 38.05) < 1e-12);
    assert.equal(segs[2]?.center[1], 0);
    assert.equal(segs[2]?.center[2], 0.5);
    assert.deepEqual(segs[2]?.radii, [0.25, 1.75, 0.25]);
    assert.equal(segs[2]?.robustness, -0.75);
    assert.ok((segs[2]?.robustness ?? 0) < 0);
  });

  it("applies lateralCenter, laneHalfWidth, height, and scale options and handles empty tubes", () => {
    assert.deepEqual(oddTubeToReachabilitySegments([]), []);

    const tube: OddReachabilityTubeStepLike[] = [
      {
        time: 0.5,
        egoX: [10, 16],
        leadX: [50, 56],
        egoSpeed: [20, 28],
        gap: [34, 46],
        rssMargin: [2.0, 5.0],
        latFrictionMargin: [-0.3, 1.0],
      },
    ];

    const scaled = oddTubeToReachabilitySegments(tube, {
      lateralCenter: -3.5,
      laneHalfWidth: 1.8,
      height: 1.2,
      scale: 0.1,
    });

    assert.equal(scaled.length, 1);
    assert.ok(Math.abs((scaled[0]?.center[0] ?? 0) - 1.3) < 1e-12);
    assert.ok(Math.abs((scaled[0]?.center[1] ?? 0) - -0.35) < 1e-12);
    assert.ok(Math.abs((scaled[0]?.center[2] ?? 0) - 0.12) < 1e-12);
    assert.ok(Math.abs((scaled[0]?.radii[0] ?? 0) - 0.3) < 1e-12);
    assert.ok(Math.abs((scaled[0]?.radii[1] ?? 0) - 0.18) < 1e-12);
    assert.equal(scaled[0]?.radii[2], 0.25); // 0.25 * 8 * 0.1 = 0.2 -> clamped to 0.25
    assert.equal(scaled[0]?.robustness, -0.3);
  });
});
