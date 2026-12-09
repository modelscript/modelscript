// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MujocoBodyPose, MujocoRolloutResult, SpaceAnchorManifest } from "@modelscript/simulate";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import {
  buildArm6DofCadComponents,
  convertMujocoPoseToThree,
  directionToYAlignedEulerDeg,
  toMujocoVerification3DOverlay,
} from "../src/mujoco-animator";
import {
  disposeMujocoWorker,
  runMujocoRolloutAsync,
  trainMujocoPolicyAsync,
  verifyMujocoPolicyAsync,
} from "../src/mujoco-local-runner";
import type { MujocoWasmLoadStatus, MujocoWorkerRequest } from "../src/mujoco.worker";

function makeSyntheticRollout(backendUsed: "wasm" | "analytic"): MujocoRolloutResult {
  return {
    t: [0, 0.02],
    y: [
      [0, 0, 0.5],
      [0.01, 0, 0.5],
    ],
    states: ["base.x", "base.y", "base.z"],
    finalBasePos: [0.01, 0, 0.5],
    finalBaseQuat: [1, 0, 0, 0],
    minBaseZ: 0.5,
    maxBaseZ: 0.5,
    minClearanceM: 0.25,
    minKeepOutDistanceM: 0.25,
    contacts: [],
    clearanceHistory: [
      {
        id: "clr-0",
        time: 0,
        partA: "ee_tip",
        partB: "keepout_obstacle",
        pointA: [0.2, 0, 0.5],
        pointB: [0.46, 0.22, 0.76],
        distance: 0.25,
        requiredClearance: 0.04,
        isViolation: false,
      },
    ],
    bodyNames: ["trunk"],
    bodyPoses: [
      [{ name: "trunk", pos: [0, 0, 0.5], quat: [1, 0, 0, 0] }],
      [{ name: "trunk", pos: [0.01, 0, 0.5], quat: [1, 0, 0, 0] }],
    ],
    backendUsed,
    stepCount: 2,
    elapsedMs: 1,
  };
}

const TEST_ANCHOR: SpaceAnchorManifest = {
  schemaVersion: "1.0.0",
  spaceId: "test-cell",
  physicsProxy: { floorZ: 0, gravity: [0, 0, -9.81] },
  anchors: {
    robotSpawn: { pos: [0, 0, 0] },
    keepOutZones: [
      {
        id: "keepout_obstacle",
        label: "Keep-Out Zone",
        box: [
          [0.38, 0.14, 0.66],
          [0.54, 0.3, 0.86],
        ],
        minClearanceM: 0.04,
      },
    ],
  },
};

describe("mujoco-runtime", () => {
  it("normalizes non-unit quaternions and converts MuJoCo Z-up poses to Three.js Y-up", () => {
    const res = convertMujocoPoseToThree([1.25, -2.5, 0.75], [2, 0, 0, 0], [0.25, 0.5, -0.25]);
    assert.deepEqual(res.position, [1.5, 0.5, 2.0]);
    assert.deepEqual(res.quaternion, [0, 0, 0, 1]);

    const unnorm = convertMujocoPoseToThree([0, 0, 0], [3, 4, 0, 0]);
    const qNorm = Math.hypot(...unnorm.quaternion);
    assert.ok(Math.abs(qNorm - 1.0) < 1e-12);
    // [w=3, x=4, y=0, z=0] -> Three [qx=4/5, qy=0, qz=0, qw=3/5]
    assert.ok(Math.abs(unnorm.quaternion[0] - 0.8) < 1e-12);
    assert.ok(Math.abs(unnorm.quaternion[3] - 0.6) < 1e-12);
  });

  it("reuses identical cached proceduralMesh object references across frames while updating transforms", () => {
    const q1 = [0.0, 0.1, -0.2, 0.0, 0.3, 0.0];
    const q2 = [0.7, -0.4, 0.5, 0.6, -0.5, 0.8];

    const frame1 = buildArm6DofCadComponents(q1, {
      preset: "pick_place",
      ghostJointAngles: q2,
      pokeArrow: { bodyName: "forearm", force: [10, -20, 15] },
    });
    const frame2 = buildArm6DofCadComponents(q2, {
      preset: "pick_place",
      ghostJointAngles: q1,
      pokeArrow: { bodyName: "forearm", force: [10, -20, 15] },
    });

    assert.equal(frame1.length, frame2.length);
    for (let i = 0; i < frame1.length; i++) {
      const c1 = frame1[i]!;
      const c2 = frame2[i]!;
      assert.equal(c1.name, c2.name);
      assert.strictEqual(c1.proceduralMesh, c2.proceduralMesh, `proceduralMesh reference mismatch for ${c1.name}`);
    }

    const upper1 = frame1.find((c) => c.name === "upper_arm")!;
    const upper2 = frame2.find((c) => c.name === "upper_arm")!;
    assert.notDeepEqual(upper1.cad.position, upper2.cad.position);
    assert.notDeepEqual(upper1.cad.rotation, upper2.cad.rotation);

    const obs = frame1.find((c) => c.name === "keepout_obstacle")!;
    assert.ok(Math.abs(obs.cad.position[0] - 0.46) < 1e-9);
    assert.ok(Math.abs(obs.cad.position[1] - 0.76) < 1e-9);
    assert.ok(Math.abs(obs.cad.position[2] + 0.22) < 1e-9);
    assert.ok(Math.abs(obs.cad.scale![0] - 0.16) < 1e-9);
    assert.ok(Math.abs(obs.cad.scale![1] - 0.2) < 1e-9);
    assert.ok(Math.abs(obs.cad.scale![2] - 0.16) < 1e-9);

    // Cylinder end-cap normals must include exact flat (0, -1, 0) and (0, 1, 0) normals
    const cylNormals = upper1.proceduralMesh!.normals!;
    let hasBottomCapNormal = false;
    let hasTopCapNormal = false;
    for (let i = 0; i < cylNormals.length; i += 3) {
      const nx = cylNormals[i]!;
      const ny = cylNormals[i + 1]!;
      const nz = cylNormals[i + 2]!;
      if (nx === 0 && ny === -1 && nz === 0) hasBottomCapNormal = true;
      if (nx === 0 && ny === 1 && nz === 0) hasTopCapNormal = true;
    }
    assert.ok(hasBottomCapNormal);
    assert.ok(hasTopCapNormal);
  });

  it("orients +Y unit cylinder along arbitrary directions including +Y, -Y, +X, and -Z", () => {
    const cases: Array<[number, number, number]> = [
      [0, 1, 0],
      [0, -1, 0],
      [1, 0, 0],
      [-1, 0, 0],
      [0, 0, 1],
      [0, 0, -1],
      [1, 2, -3],
      [-0.4, -0.8, 0.45],
    ];
    const degToRad = Math.PI / 180;

    for (const dir of cases) {
      const [rx, ry, rz] = directionToYAlignedEulerDeg(dir);
      const euler = new THREE.Euler(rx * degToRad, ry * degToRad, rz * degToRad, "XYZ");
      const rotated = new THREE.Vector3(0, 1, 0).applyEuler(euler);
      const expected = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize();
      assert.ok(
        rotated.distanceTo(expected) < 1e-6,
        `Direction [${dir.join(", ")}] -> euler [${rx}, ${ry}, ${rz}] produced [${rotated.toArray().join(", ")}]`,
      );
    }
  });

  it("uses bodyPoses when supplied to buildArm6DofCadComponents", () => {
    const q = [0, 0, 0, 0, 0, 0];
    const bodyPoses: MujocoBodyPose[] = [
      { name: "pedestal_base", pos: [0, 0, 0], quat: [1, 0, 0, 0] },
      { name: "shoulder_turret", pos: [0, 0, 0.36], quat: [1, 0, 0, 0] },
      { name: "upper_arm", pos: [0, 0, 0.5], quat: [1, 0, 0, 0] },
      { name: "forearm", pos: [0.1, 0.2, 0.9], quat: [1, 0, 0, 0] },
      { name: "wrist_1", pos: [0.44, 0.2, 0.9], quat: [1, 0, 0, 0] },
      { name: "wrist_2", pos: [0.54, 0.2, 0.9], quat: [1, 0, 0, 0] },
      { name: "ee_wrist", pos: [0.62, 0.2, 0.9], quat: [1, 0, 0, 0] },
    ];
    const comps = buildArm6DofCadComponents(q, { bodyPoses });
    const elbow = comps.find((c) => c.name === "elbow_collar")!;
    // MuJoCo [0.1, 0.2, 0.9] -> Three.js [0.1, 0.9, -0.2]
    assert.deepEqual(elbow.cad.position, [0.1, 0.9, -0.2]);
    const tip = comps.find((c) => c.name === "ee_tip")!;
    // ee_wrist [0.62, 0.2, 0.9] + rotated [0.06, 0, 0] -> [0.68, 0.2, 0.9] -> Three [0.68, 0.9, -0.2]
    assert.ok(Math.abs(tip.cad.position[0] - 0.68) < 1e-9);
    assert.ok(Math.abs(tip.cad.position[1] - 0.9) < 1e-9);
    assert.ok(Math.abs(tip.cad.position[2] + 0.2) < 1e-9);
  });

  it("distinguishes analytic vs wasm backend in toMujocoVerification3DOverlay summary", () => {
    const analyticOverlay = toMujocoVerification3DOverlay(makeSyntheticRollout("analytic"), TEST_ANCHOR);
    assert.match(analyticOverlay.summary, /^Analytic \(approximate\) rollout checked/);

    const wasmOverlay = toMujocoVerification3DOverlay(makeSyntheticRollout("wasm"), TEST_ANCHOR);
    assert.match(wasmOverlay.summary, /^MuJoCo-WASM rollout verified/);
  });

  it("disposeMujocoWorker cleans up cleanly with no active worker and rejects pending requests", async () => {
    // Safe no-op when no active worker or pending requests
    assert.doesNotThrow(() => disposeMujocoWorker());

    const origWorker = globalThis.Worker;
    const posted: MujocoWorkerRequest[] = [];
    let terminated = false;

    class MockWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: ((ev: MessageEvent) => void) | null = null;
      postMessage(msg: MujocoWorkerRequest) {
        posted.push(msg);
      }
      terminate() {
        terminated = true;
      }
    }

    try {
      (globalThis as { Worker: unknown }).Worker = MockWorker;

      const pending = runMujocoRolloutAsync({ mjcfXml: "<mujoco/>" });
      assert.equal(posted.length, 1);
      disposeMujocoWorker();
      assert.equal(terminated, true);
      await assert.rejects(pending, (err: Error) => err.name === "AbortError" && /disposed/.test(err.message));

      // Verify abort signal sends cancel and rejects cleanly
      const ac = new AbortController();
      const cancellable = trainMujocoPolicyAsync({ signal: ac.signal, iterations: 4 });
      ac.abort();
      await assert.rejects(cancellable, (err: Error) => err.name === "AbortError");
      assert.ok(posted.some((m) => m.type === "cancel"));
    } finally {
      disposeMujocoWorker();
      (globalThis as { Worker: unknown }).Worker = origWorker;
    }
  });

  it("emits worker_failed and rejects verify/train when Worker crashes instead of freezing main thread", async () => {
    const origWorker = globalThis.Worker;
    let workerConstructed = false;

    class CrashingWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: ((ev: MessageEvent) => void) | null = null;
      constructor() {
        workerConstructed = true;
      }
      postMessage(_msg: MujocoWorkerRequest) {
        queueMicrotask(() => {
          this.onerror?.({ message: "boom" } as ErrorEvent);
        });
      }
      terminate() {}
    }

    try {
      (globalThis as { Worker: unknown }).Worker = CrashingWorker;
      const statuses: MujocoWasmLoadStatus[] = [];
      await assert.rejects(
        verifyMujocoPolicyAsync({
          reluLayers: [],
          onStatus: (s) => statuses.push(s),
        }),
        /boom|failed/i,
      );
      assert.ok(statuses.includes("worker_failed"));
      assert.equal(workerConstructed, true);
    } finally {
      disposeMujocoWorker();
      (globalThis as { Worker: unknown }).Worker = origWorker;
    }
  });
});
