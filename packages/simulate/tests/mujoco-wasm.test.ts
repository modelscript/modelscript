// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import {
  composeAnchoredMjcf,
  MujocoWasmSession,
  parseSpaceAnchorManifest,
  registerMujocoWasmLoader,
  runMujocoRollout,
  validateSpaceAnchorManifest,
  type MujocoWasmModule,
  type SpaceAnchorManifest,
  type TrainedROM,
} from "../src/index.js";

const SAMPLE_QUADRUPED_MJCF = `
<mujoco model="mini_quadruped">
  <option timestep="0.005" gravity="0 0 -9.81"/>
  <default>
    <joint damping="0.8"/>
    <geom friction="0.9 0.005 0.0001"/>
    <position kp="24" kv="2.5"/>
  </default>
  <worldbody>
    <body name="trunk" pos="0 0 0.34">
      <freejoint name="root"/>
      <inertial pos="0 0 0" mass="3.2" diaginertia="0.04 0.06 0.08"/>
      <geom name="trunk_geom" type="box" size="0.16 0.10 0.05"/>
      <body name="fl_leg" pos="0.12 0.08 -0.05">
        <joint name="fl_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <inertial pos="0 0 -0.12" mass="0.4" diaginertia="0.005 0.005 0.002"/>
        <geom name="fl_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
      <body name="fr_leg" pos="0.12 -0.08 -0.05">
        <joint name="fr_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <inertial pos="0 0 -0.12" mass="0.4" diaginertia="0.005 0.005 0.002"/>
        <geom name="fr_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
      <body name="rl_leg" pos="-0.12 0.08 -0.05">
        <joint name="rl_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <inertial pos="0 0 -0.12" mass="0.4" diaginertia="0.005 0.005 0.002"/>
        <geom name="rl_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
      <body name="rr_leg" pos="-0.12 -0.08 -0.05">
        <joint name="rr_hip" type="hinge" axis="0 1 0" range="-1.2 1.2" damping="0.8"/>
        <inertial pos="0 0 -0.12" mass="0.4" diaginertia="0.005 0.005 0.002"/>
        <geom name="rr_foot" type="sphere" pos="0 0 -0.24" size="0.025"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <position name="act_fl" joint="fl_hip" kp="28" kv="2.5" gear="1"/>
    <position name="act_fr" joint="fr_hip" kp="28" kv="2.5" gear="1"/>
    <position name="act_rl" joint="rl_hip" kp="28" kv="2.5" gear="1"/>
    <position name="act_rr" joint="rr_hip" kp="28" kv="2.5" gear="1"/>
  </actuator>
</mujoco>`;

const SAMPLE_ANCHOR: SpaceAnchorManifest = {
  schemaVersion: "1.0.0",
  spaceId: "warehouse-cell-04",
  visualScene: {
    kind: "splat",
    url: "vault://scenes/warehouse.spz",
    position: [0, 0, 0],
    scale: 1,
  },
  physicsProxy: {
    floorZ: 0.0,
    gravity: [0, 0, -9.81],
    staticBoxes: [
      {
        id: "pallet_01",
        min: [1.5, -0.5, 0.0],
        max: [2.2, 0.5, 0.4],
        friction: 0.8,
      },
    ],
  },
  anchors: {
    robotSpawn: { pos: [0.5, 0.2, 0.0] },
    goalZone: { id: "dock", pos: [1.2, 0.2, 0.3], radius: 0.35 },
    keepOutZones: [
      {
        id: "human_aisle",
        label: "Human Walkway",
        box: [
          [2.0, -1.0, 0.0],
          [3.0, 1.0, 2.0],
        ],
        minClearanceM: 0.1,
      },
    ],
  },
  requirementBindings: [
    { requirementId: "REQ-LOCO-01", gateKind: "min_base_height", threshold: 0.2 },
    { requirementId: "REQ-SAFE-01", gateKind: "min_keepout_clearance", threshold: 0.1 },
  ],
};

describe("@modelscript/simulate MuJoCo-WASM & Space Anchor", () => {
  afterEach(() => {
    registerMujocoWasmLoader(null);
  });

  it("validates, parses, and composes SpaceAnchorManifest into MJCF", () => {
    const validCheck = validateSpaceAnchorManifest(SAMPLE_ANCHOR);
    assert.equal(validCheck.ok, true);

    const badCheck = validateSpaceAnchorManifest({ schemaVersion: "0.9", spaceId: "" });
    assert.equal(badCheck.ok, false);
    if (!badCheck.ok) {
      assert.ok(badCheck.errors.length >= 2);
    }

    const parsed = parseSpaceAnchorManifest(JSON.stringify(SAMPLE_ANCHOR));
    assert.equal(parsed.spaceId, "warehouse-cell-04");

    const composed = composeAnchoredMjcf(SAMPLE_QUADRUPED_MJCF, parsed);
    assert.match(composed, /space_floor/);
    assert.match(composed, /space_box_pallet_01/);
    assert.match(composed, /pos="0\.5 0\.2 0\.34"/);
  });

  it("runs deterministic rollouts, supports state snapshot branching, and reacts to randomization & wrenches", async () => {
    const r1 = await runMujocoRollout({
      mjcfXml: SAMPLE_QUADRUPED_MJCF,
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "analytic",
      durationSec: 0.5,
      dt: 0.005,
      controller: { kp: 30, kd: 2.5, torqueLimitNm: 25 },
    });
    const r2 = await runMujocoRollout({
      mjcfXml: SAMPLE_QUADRUPED_MJCF,
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "analytic",
      durationSec: 0.5,
      dt: 0.005,
      controller: { kp: 30, kd: 2.5, torqueLimitNm: 25 },
    });

    assert.equal(r1.backendUsed, "analytic");
    assert.deepEqual(r1.t, r2.t);
    assert.deepEqual(r1.y, r2.y);
    assert.ok(r1.t.length >= 100);
    assert.ok(r1.finalBasePos[2] > 0.22, `Expected standing base.z > 0.22, got ${r1.finalBasePos[2]}`);
    assert.ok(r1.minKeepOutDistanceM > 1.0, `Expected clear of human_aisle, got ${r1.minKeepOutDistanceM}`);
    assert.ok(r1.peakContactForceN > 0, "Expected ground contact forces");
    assert.equal(r1.bodyPoses.length, r1.t.length);

    // State snapshot & branching with external wrench
    const session = await MujocoWasmSession.create({
      mjcfXml: SAMPLE_QUADRUPED_MJCF,
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "analytic",
    });
    for (let i = 0; i < 20; i++) session.step([0, 0, 0, 0]);
    const branchSnap = session.getState();
    const unpushed = session.step([0, 0, 0, 0]);

    session.setState(branchSnap);
    session.applyExternalWrench("trunk", [45, 0, 0]);
    const pushed = session.step([0, 0, 0, 0]);
    assert.ok(
      pushed.qvel[0]! > unpushed.qvel[0]! + 0.01,
      `Expected positive X impulse from wrench (${pushed.qvel[0]} vs ${unpushed.qvel[0]})`,
    );

    // Domain randomization: heavier mass should change contact force
    const heavy = await runMujocoRollout({
      mjcfXml: SAMPLE_QUADRUPED_MJCF,
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "analytic",
      durationSec: 0.3,
      randomization: { massScale: 2.0, frictionScale: 0.5, gravityZ: -12.0 },
      controller: { kp: 30, kd: 2.5 },
    });
    assert.ok(heavy.peakContactForceN > r1.peakContactForceN * 0.9);
    session.dispose();
  });

  it("runs native mujoco-js WASM mj_step, contacts, state branching, and domain randomization", async () => {
    const makeCalibratedQuadruped = (kp: number, kv: number): string => {
      const leg = (p: string, hx: number, hy: number): string => `
      <body name="${p}_thigh" pos="${hx} ${hy} -0.04">
        <joint name="${p}_hip" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
        <inertial pos="-0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
        <geom name="${p}_thigh_geom" type="capsule" fromto="0 0 0 -0.10 0 -0.12" size="0.015" contype="0" conaffinity="0"/>
        <body name="${p}_shin" pos="-0.10 0 -0.12">
          <joint name="${p}_knee" type="hinge" axis="0 1 0" range="-1.4 1.4" damping="0.1" armature="0.06"/>
          <inertial pos="0.05 0 -0.06" mass="0.25" diaginertia="0.002 0.002 0.001"/>
          <geom name="${p}_foot" type="sphere" pos="0.10 0 -0.12" size="0.025" friction="0.6 0.005 0.0001"/>
        </body>
      </body>`;
      return `<mujoco model="mini_quadruped_calibrated">
  <compiler angle="radian"/>
  <option timestep="0.005" gravity="0 0 -9.81"/>
  <worldbody>
    <body name="trunk" pos="0 0 0.31">
      <freejoint name="root"/>
      <inertial pos="0 0 0" mass="3.2" diaginertia="0.05 0.08 0.10"/>
      <geom name="trunk_geom" type="box" size="0.16 0.08 0.05"/>
${leg("fl", 0.12, 0.11)}
${leg("fr", 0.12, -0.11)}
${leg("rl", -0.12, 0.11)}
${leg("rr", -0.12, -0.11)}
    </body>
  </worldbody>
  <actuator>
    <position name="act_fl_hip" joint="fl_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_fl_knee" joint="fl_knee" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_fr_hip" joint="fr_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_fr_knee" joint="fr_knee" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rl_hip" joint="rl_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rl_knee" joint="rl_knee" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rr_hip" joint="rr_hip" kp="${kp}" kv="${kv}" gear="1"/>
    <position name="act_rr_knee" joint="rr_knee" kp="${kp}" kv="${kv}" gear="1"/>
  </actuator>
</mujoco>`;
    };

    const weak = await runMujocoRollout({
      mjcfXml: makeCalibratedQuadruped(1.0, 0.1),
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "wasm",
      durationSec: 0.8,
      dt: 0.005,
    });
    assert.equal(weak.backendUsed, "wasm");
    assert.ok(weak.finalBasePos[2] < 0.23, `Expected weak kp=1.0 to sag < 0.23m, got ${weak.finalBasePos[2]}`);

    const tuned = await runMujocoRollout({
      mjcfXml: makeCalibratedQuadruped(30.0, 3.0),
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "wasm",
      durationSec: 0.8,
      dt: 0.005,
      controller: { kp: 30, kd: 3.0 },
    });
    assert.equal(tuned.backendUsed, "wasm");
    assert.ok(tuned.finalBasePos[2] >= 0.25, `Expected tuned kp=30.0 to stand >= 0.25m, got ${tuned.finalBasePos[2]}`);
    assert.ok(tuned.contacts.length > 0, "Expected real MuJoCo contacts");

    // Native WASM snapshot restore + deterministic branching & external wrench
    const session = await MujocoWasmSession.create({
      mjcfXml: makeCalibratedQuadruped(30.0, 3.0),
      spaceAnchor: SAMPLE_ANCHOR,
      backend: "wasm",
    });
    assert.equal(session.backendUsed, "wasm");
    for (let i = 0; i < 20; i++) session.step([0, 0, 0, 0, 0, 0, 0, 0]);
    const snap = session.getState();
    const stepA = session.step([0, 0, 0, 0, 0, 0, 0, 0]);

    session.setState(snap);
    const stepB = session.step([0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(stepB.time, stepA.time);
    for (let i = 0; i < stepA.qpos.length; i++) {
      assert.ok(
        Math.abs((stepB.qpos[i] ?? 0) - (stepA.qpos[i] ?? 0)) < 1e-12,
        `qpos[${i}] diverged after state restore: ${stepB.qpos[i]} vs ${stepA.qpos[i]}`,
      );
    }

    session.setState(snap);
    session.applyExternalWrench("trunk", [45, 0, 0]);
    const pushed = session.step([0, 0, 0, 0, 0, 0, 0, 0]);
    assert.ok(pushed.qvel[0]! > stepA.qvel[0]! + 0.01);

    session.clearExternalWrenches();
    session.applyDomainRandomization({ massScale: 1.5, frictionScale: 0.5, gravityZ: -12.0 });
    const randStep = session.step([0, 0, 0, 0, 0, 0, 0, 0]);
    assert.ok(randStep.time > pushed.time);
    session.dispose();
  });

  it("mounts assets into Emscripten MEMFS, rejects path traversal, and executes mj_step via pluggable WASM loader", async () => {
    const writtenFiles = new Map<string, string | Uint8Array>();
    let stepCalls = 0;

    const mockWasm: MujocoWasmModule = {
      FS: {
        mkdir: () => {},
        writeFile: (p, data) => {
          writtenFiles.set(p, data);
        },
        unlink: (p) => {
          writtenFiles.delete(p);
        },
      },
      MjModel: {
        loadFromXML: () => ({
          nq: 11,
          nv: 10,
          nu: 4,
          nbody: 2,
          njnt: 4,
          ngeom: 2,
          body_mass: new Float64Array([1, 3.2]),
          geom_friction: new Float64Array([0.9, 0.9]),
          dof_damping: new Float64Array([0.5, 0.5, 0.5, 0.5]),
          actuator_gear: new Float64Array([1, 1, 1, 1]),
          opt: { timestep: 0.005, gravity: new Float64Array([0, 0, -9.81]) },
        }),
      },
      MjData: class {
        time = 0;
        qpos = new Float64Array([0, 0, 0.34, 1, 0, 0, 0, 0, 0, 0, 0]);
        qvel = new Float64Array(10);
        ctrl = new Float64Array(4);
        xpos = new Float64Array([0, 0, 0, 0, 0, 0.34]);
        xquat = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0]);
        xfrc_applied = new Float64Array(12);
        qfrc_actuator = new Float64Array(4);
      },
      mj_step: (_m, d) => {
        stepCalls++;
        d.time += 0.005;
        d.qpos[2] = 0.34;
        d.xpos[5] = 0.34;
      },
      mj_forward: () => {},
      mj_resetData: (_m, d) => {
        d.time = 0;
      },
      mj_getState: (_m, d, state) => {
        state[0] = d.time;
      },
      mj_setState: (_m, d, state) => {
        d.time = state[0] ?? 0;
      },
    };

    registerMujocoWasmLoader(async () => mockWasm);

    // Reject path traversal before touching MEMFS
    await assert.rejects(
      () =>
        MujocoWasmSession.create({
          mjcfXml: SAMPLE_QUADRUPED_MJCF,
          assets: { "../secret.txt": "bad" },
          backend: "wasm",
        }),
      /traversal|Unsafe/i,
    );

    const res = await runMujocoRollout({
      mjcfXml: SAMPLE_QUADRUPED_MJCF,
      assets: { "meshes/foot.stl": new Uint8Array([1, 2, 3]) },
      backend: "wasm",
      durationSec: 0.05,
      dt: 0.005,
      randomization: { massScale: 1.5, gravity: [0, 0, -9.81] },
    });

    assert.equal(res.backendUsed, "wasm");
    assert.ok(stepCalls >= 10);
    assert.equal(res.t.length, 10);
    // Cleaned up on dispose
    assert.equal(writtenFiles.has("/working/meshes/foot.stl"), false);
  });

  it("steps closed-loop ONNX / SampledPolicyController with command delay inside runMujocoRollout", async () => {
    const inputNames = Array.from({ length: 14 }, (_, i) => `obs_${i}`);
    const outputNames = ["fl_hip", "fr_hip", "rl_hip", "rr_hip"];
    const rom: TrainedROM = {
      architecture: "mlp",
      inputNames,
      outputNames,
      inputScaling: inputNames.map(() => ({ mean: 0, std: 1 })),
      outputScaling: outputNames.map(() => ({ mean: 0, std: 1 })),
      weights: {
        type: "mlp",
        activation: "tanh",
        layers: [
          {
            W: Array.from({ length: 4 }, () => new Array<number>(14).fill(0)),
            b: [0.15, -0.15, 0.15, -0.15],
          },
        ],
      },
      metrics: { trainMSE: 0, valMSE: 0, r2: 1 },
    };

    const res = await runMujocoRollout({
      mjcfXml: SAMPLE_QUADRUPED_MJCF,
      spaceAnchor: SAMPLE_ANCHOR,
      durationSec: 0.2,
      dt: 0.005,
      onnxPolicy: {
        rom,
        samplePeriod: 0.02,
        commandDelay: 0.015,
        actionScale: 0.5,
        actionOffset: 0.0,
        kp: 28,
        kd: 2.5,
      },
    });

    assert.equal(res.t.length, 40);
    assert.ok(res.finalBasePos[2] > 0.22);
    const flIdx = res.states.indexOf("fl_hip.q");
    const frIdx = res.states.indexOf("fr_hip.q");
    assert.ok(flIdx >= 0 && frIdx >= 0);
    const lastRow = res.y[res.y.length - 1]!;
    assert.ok(lastRow[flIdx]! > 0.005, `Expected positive fl_hip.q actuation, got ${lastRow[flIdx]}`);
    assert.ok(lastRow[frIdx]! < -0.005, `Expected negative fr_hip.q actuation, got ${lastRow[frIdx]}`);
  });
});
