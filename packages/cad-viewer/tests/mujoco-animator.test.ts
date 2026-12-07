// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SpaceAnchorManifest } from "@modelscript/simulate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMujocoAnimationBindings,
  buildMujocoGhostSamples,
  buildSpaceKeepOutBarrierShells,
  convertMujocoPoseToThree,
  extractMujocoClearanceHistory,
  runLocalMujocoRollout,
  toMujocoVerification3DOverlay,
} from "../src/mujoco-animator";
import { forkMujocoRolloutWithWrench } from "../src/mujoco-local-runner";

const TEST_MJCF = `
<mujoco model="viewer_quadruped">
  <option timestep="0.005" gravity="0 0 -9.81"/>
  <worldbody>
    <body name="trunk" pos="0 0 0.34">
      <freejoint name="root"/>
      <inertial pos="0 0 0" mass="3.0" diaginertia="0.04 0.04 0.04"/>
      <geom name="trunk_box" type="box" size="0.15 0.1 0.05"/>
      <body name="leg" pos="0 0 -0.05">
        <joint name="hip" type="hinge" axis="0 1 0" range="-1 1"/>
        <geom name="foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="act_hip" joint="hip" kp="28" kv="2.5" gear="1"/>
  </actuator>
</mujoco>`;

const TEST_ANCHOR: SpaceAnchorManifest = {
  schemaVersion: "1.0.0",
  spaceId: "viewer-cell",
  physicsProxy: { floorZ: 0, gravity: [0, 0, -9.81] },
  anchors: {
    robotSpawn: { pos: [0.2, 0.1, 0.0] },
    keepOutZones: [
      {
        id: "zone_a",
        label: "Safety Zone A",
        box: [
          [1.0, -0.5, 0.0],
          [2.0, 0.5, 1.5],
        ],
        minClearanceM: 0.1,
      },
    ],
  },
};

describe("mujoco-animator", () => {
  it("converts MuJoCo Z-up poses and quaternions to Three.js Y-up with unit length", () => {
    const three = convertMujocoPoseToThree([1.0, 2.0, 0.5], [1, 0, 0, 0], [0.5, -0.5, 0.1]);
    assert.deepEqual(three.position, [1.5, 0.6, -1.5]);
    assert.deepEqual(three.quaternion, [0, 0, 0, 1]);

    const rot = convertMujocoPoseToThree([0, 0, 0], [Math.SQRT1_2, 0, Math.SQRT1_2, 0]);
    const qNorm = Math.hypot(...rot.quaternion);
    assert.ok(Math.abs(qNorm - 1.0) < 1e-12);
    // MuJoCo Y rotation maps to Three -Z rotation
    assert.ok(Math.abs(rot.quaternion[2] + Math.SQRT1_2) < 1e-12);
  });

  it("builds AnimationBindings, GhostPoseSamples, BarrierShells, and DynamicClearanceVectors", async () => {
    const rollout = await runLocalMujocoRollout({
      mjcfXml: TEST_MJCF,
      spaceAnchor: TEST_ANCHOR,
      durationSec: 0.1,
      dt: 0.005,
      controller: { kp: 28, kd: 2.5 },
    });

    const bindings = buildMujocoAnimationBindings(rollout.bodyNames);
    assert.equal(bindings.length, rollout.bodyNames.length);
    assert.equal(bindings[0]!.bindings.length, 6);

    const ghosts = buildMujocoGhostSamples([
      { label: "nominal", paramValues: { massScale: 1.0 }, rollout },
      { label: "heavy", paramValues: { massScale: 1.5 }, isCounterexample: true, rollout },
    ]);
    assert.equal(ghosts.length, 2);
    assert.equal(ghosts[0]!.t.length, rollout.t.length);

    const shells = buildSpaceKeepOutBarrierShells(TEST_ANCHOR.anchors.keepOutZones);
    assert.equal(shells.length, 1);
    assert.equal(shells[0]!.vertices.length, 24 * 3);
    assert.equal(shells[0]!.indices.length, 12 * 3);
    assert.equal(shells[0]!.normals?.length, 24 * 3);

    const clearances = extractMujocoClearanceHistory(rollout);
    assert.ok(clearances.length > 0);
    assert.equal(clearances[0]!.partB, "zone_a");
    // Three.js Y-up coordinate must be >= 0 for above-floor points
    assert.ok(clearances[0]!.pointA[1] >= 0);

    // Safe Verification3DOverlayPayload
    const safeOverlay = toMujocoVerification3DOverlay(rollout, TEST_ANCHOR, [{ label: "heavy", rollout }]);
    assert.equal(safeOverlay.version, 1);
    assert.equal(safeOverlay.isCertifiedSafe, true);
    assert.equal(safeOverlay.verdict, "passed");
    assert.ok((safeOverlay.flowpipes?.["trunk"]?.length ?? 0) === rollout.t.length);
    assert.equal(safeOverlay.barrierShells?.length, 1);
    assert.equal(safeOverlay.counterexamples, undefined);

    // Violating Verification3DOverlayPayload when spawn sits inside keep-out zone
    const collidingAnchor: SpaceAnchorManifest = {
      ...TEST_ANCHOR,
      anchors: {
        ...TEST_ANCHOR.anchors,
        robotSpawn: { pos: [1.5, 0.0, 0.0] },
      },
    };
    const badRollout = await runLocalMujocoRollout({
      mjcfXml: TEST_MJCF,
      spaceAnchor: collidingAnchor,
      durationSec: 0.05,
      dt: 0.005,
      controller: { kp: 28, kd: 2.5 },
    });
    const badOverlay = toMujocoVerification3DOverlay(badRollout, collidingAnchor);
    assert.equal(badOverlay.isCertifiedSafe, false);
    assert.equal(badOverlay.verdict, "violated");
    assert.ok((badOverlay.counterexamples?.length ?? 0) >= 1);
    assert.ok((badOverlay.spatialPins?.length ?? 0) >= 1);
  });

  it("forks an adversarial RLVR corner rollout via forkMujocoRolloutWithWrench", async () => {
    const forkedRes = await forkMujocoRolloutWithWrench(
      {
        mjcfXml: TEST_MJCF,
        spaceAnchor: TEST_ANCHOR,
        durationSec: 0.3,
        dt: 0.005,
        controller: { kp: 28, kd: 2.5 },
      },
      {
        forkTimeSec: 0.05,
        bodyName: "trunk",
        force: [35, 0, 0],
        wrenchDurationSec: 0.2,
      },
    );

    assert.equal(forkedRes.ghostSamples.length, 2);
    assert.ok(forkedRes.forked.finalBasePos[0] > forkedRes.nominal.finalBasePos[0] + 0.01);
    assert.equal(forkedRes.cornerSpec.paramOverrides["pushForceX"], 35);
    assert.ok((forkedRes.overlay.flowpipes?.["trunk"]?.length ?? 0) > 0);
  });
});
