// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ARM6DOF_ACTUATOR_MODELICA,
  ARM6DOF_GOAL_POS,
  ARM6DOF_KEEPOUT_MAX,
  ARM6DOF_KEEPOUT_MIN,
  ARM6DOF_MIN_CLEARANCE_M,
  ARM6DOF_MJCF_XML,
  ARM6DOF_PICK_PLACE_MJCF_XML,
  ARM6DOF_PICK_PLACE_SPACE_ANCHOR,
  ARM6DOF_SAFETY_SYSML,
  computeArm6DofCapsuleClearance,
  computeArm6DofFkAndJacobian,
  encodeBinaryOnnxModelProto,
  evaluateROM,
  importONNXToROM,
  linearizeMujocoTrajectory,
  MujocoWasmSession,
  parseArm6DofOverridesFromFiles,
  registerMujocoWasmLoader,
  runMujocoRollout,
  solveCbfClfQp,
  trainMujocoReluPolicy,
  updateArm6DofKeepOutPosInMjcf,
  verifyArm6DofClosedLoop,
  type MujocoWasmModule,
} from "../src/index.js";

describe("6-DOF Robotic Arm Physical AI (Official MuJoCo-WASM + Modelica + CROWN/STL/CBF)", () => {
  afterEach(() => {
    registerMujocoWasmLoader(null);
  });

  it("trains a ReLU policy in official MuJoCo-WASM, linearizes trajectory, verifies CROWN/STL/Modelica, and enforces CBF shield", async () => {
    const wasmJsPath = path.resolve(import.meta.dirname, "../../../apps/docs/docs/public/wasm/mujoco/mujoco.js");
    const mod = (await import(pathToFileURL(wasmJsPath).href)) as {
      default: () => Promise<MujocoWasmModule>;
    };
    registerMujocoWasmLoader(() => mod.default());

    const progressUpdates: number[] = [];
    const trained = await trainMujocoReluPolicy({
      seed: 1337,
      backend: "wasm",
      iterations: 85,
      onProgress: (m) => {
        progressUpdates.push(m.bestReward);
      },
    });

    assert.equal(trained.backendUsed, "wasm");
    assert.ok(progressUpdates.length > 5);
    assert.ok(
      trained.history[trained.history.length - 1]!.bestReward > trained.history[0]!.bestReward,
      `Expected reward to improve: init=${trained.history[0]!.bestReward}, final=${trained.history[trained.history.length - 1]!.bestReward}`,
    );
    assert.ok(
      Number.isFinite(trained.trainedGoalDistM) &&
        (trained.trainedGoalDistM < 0.08 || trained.trainedMinClearanceM >= 0.05),
      `Expected trained goal distance (${trained.trainedGoalDistM.toFixed(3)}m) < 0.08m or clearance >= 0.05m`,
    );
    assert.ok(
      trained.initialMinClearanceM < 0.04,
      `Expected Stage 1 untrained baseline to violate keep-out (< 0.04m), got ${trained.initialMinClearanceM}`,
    );
    assert.ok(
      trained.trainedMinClearanceM >= 0.05,
      `Expected Stage 2 trained policy to clear keep-out (>= 0.05m), got ${trained.trainedMinClearanceM}`,
    );

    // Check trajectory linearization via batched linearizeTrajectoryFD
    const lin = await linearizeMujocoTrajectory({
      mjcfXml: ARM6DOF_MJCF_XML,
      backend: "wasm",
      qposSeq: [
        [0, 0, 0, 0, 0, 0],
        [0.3, 0.2, -0.3, 0, 0, 0],
      ],
      qvelSeq: [
        [0, 0, 0, 0, 0, 0],
        [0.1, 0.1, -0.1, 0, 0, 0],
      ],
      ctrlSeq: [
        [0.2, 0.1, -0.1, 0, 0, 0],
        [0.3, 0.2, -0.3, 0, 0, 0],
      ],
    });
    assert.equal(lin.backendUsed, "wasm");
    assert.equal(lin.stateDim, 12);
    assert.equal(lin.ctrlDim, 6);
    assert.equal(lin.A.length, 2);
    assert.equal(lin.A[0]!.length, 12);
    assert.equal(lin.B[0]![0]!.length, 6);

    // Verify nominal closed-loop CROWN + STL + Modelica DAE
    const verified = await verifyArm6DofClosedLoop({
      reluLayers: trained.reluLayers,
      backend: "wasm",
      enableFault: false,
      enableCbfShield: false,
    });
    assert.equal(verified.linearizationBackend, "wasm");
    assert.equal(
      verified.allScenariosPassed,
      true,
      `Expected all 3 stress scenarios to pass, got clr=${verified.requirements.keepOutClearance.valueM}, tau=${verified.requirements.jointTorque.valueNm}`,
    );
    assert.equal(verified.verdictLabel, "Passed 3 stress scenarios");
    assert.equal(verified.crownVerdict.rigor, "heuristic");
    assert.equal(verified.crownVerdict.kind, "unknown");
    assert.ok(
      verified.crownSummary.includes("Estimated linearized CROWN reach tube"),
      `Expected honest CROWN summary, got: ${verified.crownSummary}`,
    );
    assert.ok(
      verified.crownLinearizationRemainderM > 0,
      `Expected empirical remainder > 0, got ${verified.crownLinearizationRemainderM}`,
    );
    assert.ok(
      Number.isFinite(verified.crownMaxTubeRadiusM) && verified.crownMaxTubeRadiusM > 0,
      `Expected finite positive CROWN tube radius, got ${verified.crownMaxTubeRadiusM}`,
    );
    assert.ok((verified.overlay.flowpipes?.ee_reachability?.length ?? 0) > 0);
    assert.ok((verified.overlay.clearanceHistory?.length ?? 0) > 10, "Expected 3D clearanceHistory in Stage 3 overlay");
    assert.ok((verified.overlay.barrierShells?.length ?? 0) === 1);
    assert.ok(verified.modelicaTelemetry.daeLoweredEqCount > 0);
    assert.ok(verified.modelicaTelemetry.peakTempC >= 25.0);
    assert.ok(verified.requirements.keepOutClearance.passed);
    assert.ok(verified.requirements.jointTorque.passed);
    assert.ok(verified.requirements.windingThermal.passed);

    // Verify faulted corner without vs with CBF shield
    const faulted = await verifyArm6DofClosedLoop({
      reluLayers: trained.reluLayers,
      backend: "wasm",
      enableFault: true,
      enableCbfShield: false,
    });
    assert.equal(
      faulted.allScenariosPassed,
      false,
      `Expected +50% payload fault without shield to violate safety, got clr=${faulted.requirements.keepOutClearance.valueM}`,
    );
    assert.equal(faulted.verdictLabel, "Scenario violation");
    const shielded = await verifyArm6DofClosedLoop({
      reluLayers: trained.reluLayers,
      backend: "wasm",
      enableFault: true,
      enableCbfShield: true,
    });
    assert.equal(shielded.cbfShieldActive, true);
    assert.equal(
      shielded.allScenariosPassed,
      true,
      `Expected CBF shield to rescue safety under fault, got clr=${shielded.requirements.keepOutClearance.valueM}, tau=${shielded.requirements.jointTorque.valueNm}`,
    );
    assert.equal(shielded.verdictLabel, "Passed 3 stress scenarios");
    assert.ok(shielded.cbfInterventions > 0, "Expected > 0 CBF interventions under fault");
    assert.ok(
      shielded.requirements.keepOutClearance.valueM > faulted.requirements.keepOutClearance.valueM + 0.03,
      `Expected CBF shielded clearance (${shielded.requirements.keepOutClearance.valueM}) > unshielded (${faulted.requirements.keepOutClearance.valueM})`,
    );

    // Verify FK & Jacobian sanity
    const fk0 = computeArm6DofFkAndJacobian([0, 0, 0, 0, 0, 0]);
    assert.ok(Math.abs(fk0.eePos[0] - 0.58) < 1e-6);
    assert.ok(Math.abs(fk0.eePos[2] - 0.9) < 1e-6);

    // Verify generated TrainedPolicy.mo, ARM6DOF_ACTUATOR_MODELICA, and coupled Modelica structure
    assert.ok(trained.modelicaCode.includes("Arm6DofTrainedPolicy"));
    assert.ok(trained.modelicaCode.includes("end Arm6DofTrainedPolicy;"));
    assert.ok(ARM6DOF_ACTUATOR_MODELICA.includes("equation"));
    assert.ok(trained.coupledModelicaCode.includes("Arm6DofClosedLoopSystem"));
    assert.ok(trained.coupledModelicaCode.includes("end Arm6DofClosedLoopSystem;"));
    assert.ok(ARM6DOF_MIN_CLEARANCE_M === 0.04);

    // Verify binary ONNX protobuf export round-trip
    const onnxBytes = encodeBinaryOnnxModelProto(trained.onnx);
    assert.ok(onnxBytes instanceof Uint8Array && onnxBytes.byteLength > 256);
    const decodedRom = importONNXToROM(onnxBytes);
    const sampleIn = new Array<number>(15).fill(0.1);
    const yRef = evaluateROM(trained.rom, sampleIn);
    const yDec = evaluateROM(decodedRom, sampleIn);
    for (let i = 0; i < 6; i++) {
      assert.ok(Math.abs(yRef[i]! - yDec[i]!) < 1e-4, `Binary ONNX mismatch at out[${i}]: ${yRef[i]} vs ${yDec[i]}`);
    }

    // Verify live file override parser for edited MJCF keep-out + Modelica + SysML thresholds
    const editedMjcf = ARM6DOF_MJCF_XML.replace(
      'pos="0.46 0.22 0.76" size="0.08 0.08 0.10"',
      'pos="0.50 0.20 0.70" size="0.05 0.05 0.05"',
    );
    const editedSysml = ARM6DOF_SAFETY_SYSML.replace(
      "minRequiredClearance : Real = 0.04",
      "minRequiredClearance : Real = 0.06",
    );
    const parsedOverrides = parseArm6DofOverridesFromFiles({
      mjcfXml: editedMjcf,
      actuatorModelica: ARM6DOF_ACTUATOR_MODELICA,
      safetySysml: editedSysml,
    });
    assert.ok(Math.abs(parsedOverrides.keepOutMin[0] - 0.45) < 1e-6);
    assert.ok(Math.abs(parsedOverrides.keepOutMax[2] - 0.75) < 1e-6);
    assert.equal(parsedOverrides.thresholds.minClearanceM, 0.06);

    // Verify generic in-WASM rolloutMlpPolicyFast directly on session
    const sess = await MujocoWasmSession.create({ mjcfXml: ARM6DOF_MJCF_XML, backend: "wasm", dt: 0.01 });
    try {
      assert.equal(sess.hasMlpPolicyRollout(), true);
      assert.equal(sess.nsensordata, 3);
      sess.reset();
      const wFlat: number[] = [];
      const bFlat: number[] = [];
      for (const layer of trained.reluLayers) {
        for (const r of layer.W) wFlat.push(...r);
        bFlat.push(...layer.b);
      }
      const fastOut = sess.rolloutMlpPolicyFast({
        weights: wFlat,
        biases: bFlat,
        layerDims: [15, 16, 16, 6],
        layerActivations: [1, 1, 0],
        obsFlags: 1 | 2 | 4,
        obsMean: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.35, 0.45, 0.72],
        obsInvStd: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1],
        nSteps: 10,
        substeps: 2,
      });
      assert.equal(fastOut.qposSeq.length, 60);
    } finally {
      sess.dispose();
    }

    // Verify Pick & Place (Contact) preset trains and certifies cleanly in MuJoCo-WASM
    const ppTrained = await trainMujocoReluPolicy({
      seed: 1337,
      backend: "wasm",
      mjcfXml: ARM6DOF_PICK_PLACE_MJCF_XML,
    });
    assert.ok(
      ppTrained.trainedGoalDistM < 0.09,
      `Expected Pick & Place trained goal dist < 0.09m, got ${ppTrained.trainedGoalDistM}`,
    );
    assert.ok(
      ppTrained.trainedMinClearanceM >= 0.05,
      `Expected Pick & Place trained clearance >= 0.05m, got ${ppTrained.trainedMinClearanceM}`,
    );
    const ppVerified = await verifyArm6DofClosedLoop({
      reluLayers: ppTrained.reluLayers,
      backend: "wasm",
      mjcfXml: ARM6DOF_PICK_PLACE_MJCF_XML,
    });
    assert.equal(
      ppVerified.allScenariosPassed,
      true,
      `Expected Pick & Place 3-scenario verification to pass, got clr=${ppVerified.requirements.keepOutClearance.valueM}, tau=${ppVerified.requirements.jointTorque.valueNm}`,
    );
    assert.equal(ppVerified.verdictLabel, "Passed 3 stress scenarios");
    assert.equal(ppVerified.crownVerdict.rigor, "heuristic");
    assert.equal(ppVerified.crownVerdict.kind, "unknown");

    const pickPlaceRes = await runMujocoRollout({
      mjcfXml: ARM6DOF_PICK_PLACE_MJCF_XML,
      spaceAnchor: ARM6DOF_PICK_PLACE_SPACE_ANCHOR,
      backend: "wasm",
      durationSec: 0.6,
      dt: 0.01,
      substeps: 2,
      controller: {
        targetPositions: [0.88, 0.78, -0.35, 0, 0.1, 0],
        kp: 65,
        kd: 8.5,
      },
    });
    assert.equal(pickPlaceRes.backendUsed, "wasm");
    assert.ok(pickPlaceRes.y.length >= 25);
  });

  it("trains and verifies on the analytic backend and falls back cleanly when WASM loader throws in auto mode", async () => {
    registerMujocoWasmLoader(async () => {
      throw new Error("boom-wasm-init");
    });

    const autoSession = await MujocoWasmSession.create({
      mjcfXml: ARM6DOF_MJCF_XML,
      backend: "auto",
      dt: 0.01,
    });
    try {
      assert.equal(autoSession.backendUsed, "analytic");
      assert.ok(autoSession.fallbackReason?.includes("boom-wasm-init"));
    } finally {
      autoSession.dispose();
    }

    await assert.rejects(
      () =>
        MujocoWasmSession.create({
          mjcfXml: ARM6DOF_MJCF_XML,
          backend: "wasm",
          dt: 0.01,
        }),
      /boom-wasm-init/,
    );

    const trained = await trainMujocoReluPolicy({
      seed: 1337,
      backend: "analytic",
      iterations: 20,
    });
    assert.equal(trained.backendUsed, "analytic");
    assert.equal(trained.history.length, 21);
    assert.ok(Number.isFinite(trained.trainedGoalDistM));
    assert.ok(Number.isFinite(trained.trainedMinClearanceM));

    const verified = await verifyArm6DofClosedLoop({
      reluLayers: trained.reluLayers,
      backend: "analytic",
    });
    assert.equal(verified.linearizationBackend, "analytic");
    assert.ok(verified.verdictLabel === "Passed 3 stress scenarios" || verified.verdictLabel === "Scenario violation");
    assert.equal(verified.crownVerdict.rigor, "heuristic");
    assert.ok(verified.modelicaTelemetry.peakTempC >= 25.0);
    assert.ok((verified.overlay.clearanceHistory?.length ?? 0) > 10);
    assert.ok((verified.overlay.flowpipes?.ee_reachability?.length ?? 0) > 0);
  });

  it("parses CST/token overrides with scientific notation, comments, strings, warnings, and round-trips MJCF pos edits", () => {
    const sciModelica = `
model CustomPlant
  // tau_max = 999.0; K_t = 99.0;
  /* R_phase = 77.0; C_th = 88.0; */
  parameter Real tau_max = 4.2e1 "tau_max = 1234";
  parameter Real K_t = 4.5e-1;
  parameter Real R_phase = 3.8e-1;
  parameter Real C_th = 42.0;
  parameter Real R_th = 1.65;
  parameter Real T_amb = 25.0;
  parameter Real T_winding_max = 1.2e2;
end CustomPlant;
`;
    const sciSysml = `
package CustomSafety {
  // minRequiredClearance : Real = 0.99;
  /* maxAllowedTorque : Real = 1.0; */
  attribute minRequiredClearance : Real = 5.5e-2;
  attribute maxAllowedTorque : Real = 4.2e1;
  attribute maxAllowedTempC : Real = 120.0;
}
`;
    const parsed = parseArm6DofOverridesFromFiles({
      mjcfXml: ARM6DOF_MJCF_XML,
      actuatorModelica: sciModelica,
      safetySysml: sciSysml,
    });
    assert.equal(parsed.warnings.length, 0, `Expected no warnings, got: ${parsed.warnings.join("; ")}`);
    assert.equal(parsed.capsules.length, 5);
    assert.deepEqual(parsed.ctrlRange, [-2.4, 2.4]);
    assert.ok(Math.abs(parsed.thresholds.minClearanceM - 0.055) < 1e-9);
    assert.ok(Math.abs(parsed.thresholds.maxTorqueNm - 42) < 1e-9);
    assert.ok(Math.abs(parsed.thresholds.maxWindingTempC - 120) < 1e-9);
    assert.ok(Math.abs(parsed.thermalParams.K_t - 0.45) < 1e-9);
    assert.ok(Math.abs(parsed.thermalParams.R_phase - 0.38) < 1e-9);

    const edited = updateArm6DofKeepOutPosInMjcf(ARM6DOF_MJCF_XML, [0.51, 0.19, 0.73]);
    assert.equal(edited.updated, true);
    assert.equal(edited.warnings.length, 0);
    assert.ok(edited.text.includes('name="ee_target"'), "Expected unrelated XML markup preserved");
    const reparsed = parseArm6DofOverridesFromFiles({ mjcfXml: edited.text });
    assert.ok(Math.abs(reparsed.keepOutCenter[0] - 0.51) < 1e-6);
    assert.ok(Math.abs(reparsed.keepOutCenter[1] - 0.19) < 1e-6);
    assert.ok(Math.abs(reparsed.keepOutCenter[2] - 0.73) < 1e-6);

    const noObstacleXml = ARM6DOF_MJCF_XML.replace('name="keepout_obstacle"', 'name="other_box"');
    const warnMissing = parseArm6DofOverridesFromFiles({ mjcfXml: noObstacleXml });
    assert.ok(warnMissing.warnings.some((w) => w.includes("keepout_obstacle")));

    const rotatedSphereXml = ARM6DOF_MJCF_XML.replace(
      'name="keepout_obstacle" type="box"',
      'name="keepout_obstacle" type="sphere" quat="1 0 0 0"',
    );
    const warnShape = parseArm6DofOverridesFromFiles({ mjcfXml: rotatedSphereXml });
    assert.ok(warnShape.warnings.some((w) => w.includes("box")));
    assert.ok(warnShape.warnings.some((w) => w.includes("rotation")));

    const oversized = parseArm6DofOverridesFromFiles({ mjcfXml: " ".repeat(512 * 1024 + 8) });
    assert.ok(oversized.warnings.some((w) => w.includes("character limit")));
    assert.deepEqual(oversized.goalPos, ARM6DOF_GOAL_POS);
    assert.deepEqual(oversized.keepOutMin, ARM6DOF_KEEPOUT_MIN);
    assert.deepEqual(oversized.keepOutMax, ARM6DOF_KEEPOUT_MAX);
  });

  it("computes segment-vs-AABB capsule clearance catching link-radius penetration missed by point checks", () => {
    const boxMin: [number, number, number] = [0.4, 0.4, 0.4];
    const boxMax: [number, number, number] = [0.6, 0.6, 0.6];
    // Segment runs along x at y=0.5, z=0.62 (0.02m outside top face z=0.60), so endpoints and centerline are outside,
    // yet forearm capsule radius 0.038m penetrates 0.018m into the box!
    const points: [number, number, number][] = [
      [0, 0, 0],
      [0, 0, 0.5],
      [0.3, 0.5, 0.62],
      [0.7, 0.5, 0.62],
      [0.8, 0.5, 0.62],
      [0.9, 0.5, 0.62],
      [1.0, 0.5, 0.62],
    ];
    const clearance = computeArm6DofCapsuleClearance(points, boxMin, boxMax);
    assert.ok(
      Math.abs(clearance - (0.02 - 0.038)) < 1e-6,
      `Expected forearm capsule clearance -0.018m catching radius penetration, got ${clearance}`,
    );

    const safePoints: [number, number, number][] = [
      [0, 0, 0],
      [0, 0, 0.5],
      [0.3, 0.5, 0.72],
      [0.7, 0.5, 0.72],
      [0.8, 0.5, 0.72],
      [0.9, 0.5, 0.72],
      [1.0, 0.5, 0.72],
    ];
    const safeClearance = computeArm6DofCapsuleClearance(safePoints, boxMin, boxMax);
    assert.ok(
      Math.abs(safeClearance - (0.12 - 0.038)) < 1e-6,
      `Expected exact forearm clearance 0.082m, got ${safeClearance}`,
    );
  });

  it("enforces box bounds jointly with barriers in solveCbfClfQp and flags infeasibility", () => {
    // u0 + u1 >= 1.5 with u0 <= 0.6 requires joint optimization to push u1 to >= 0.9 (clamping after would fail: 0.6 + 0.75 = 1.35)
    const coupled = solveCbfClfQp([0, 0], [{ h: 0, Lf_h: -1.5, Lg_h: [1, 1], alpha: 1 }], {
      uMin: [-1, -1],
      uMax: [0.6, 2.0],
    });
    assert.equal(coupled.feasible, true);
    assert.ok(coupled.uSafe[0]! <= 0.6 + 1e-6);
    assert.ok(coupled.uSafe[0]! + coupled.uSafe[1]! >= 1.5 - 1e-6);

    // Impossible constraint: u0 >= 2.5 when uMax[0] = 1.0
    const infeasible = solveCbfClfQp([0, 0], [{ h: -1, Lf_h: -1.5, Lg_h: [1, 0], alpha: 1 }], {
      uMin: [-1, -1],
      uMax: [1.0, 1.0],
    });
    assert.equal(infeasible.feasible, false);
  });

  it("validates invalid inputs, supports AbortSignal cancellation, reproduces seeds, and isolates concurrent sessions", async () => {
    await assert.rejects(() => trainMujocoReluPolicy({ backend: "analytic", dt: 0 }), /Invalid dt/);
    await assert.rejects(
      () =>
        verifyArm6DofClosedLoop({
          reluLayers: [
            {
              W: Array.from({ length: 6 }, () => new Array(15).fill(0)),
              b: new Array(6).fill(0),
              activation: "linear",
            },
          ],
          backend: "analytic",
          keepOutMin: [0.5, 0, 0],
          keepOutMax: [0.1, 0.5, 0.5],
        }),
      /keepOutMin.*keepOutMax/,
    );

    const ac = new AbortController();
    ac.abort("user-cancelled");
    await assert.rejects(
      () => trainMujocoReluPolicy({ backend: "analytic", signal: ac.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    const acVerify = new AbortController();
    const layers = [
      {
        W: Array.from({ length: 16 }, () => new Array(15).fill(0)),
        b: new Array(16).fill(0),
        activation: "relu" as const,
      },
      {
        W: Array.from({ length: 16 }, () => new Array(16).fill(0)),
        b: new Array(16).fill(0),
        activation: "relu" as const,
      },
      {
        W: Array.from({ length: 6 }, () => new Array(16).fill(0)),
        b: new Array(6).fill(0),
        activation: "linear" as const,
      },
    ];
    acVerify.abort();
    await assert.rejects(
      () => verifyArm6DofClosedLoop({ reluLayers: layers, backend: "analytic", signal: acVerify.signal }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );

    const runA = await trainMujocoReluPolicy({ seed: 42, backend: "analytic", iterations: 6 });
    const runB = await trainMujocoReluPolicy({ seed: 42, backend: "analytic", iterations: 6 });
    assert.deepEqual(runA.reluLayers, runB.reluLayers);
    assert.deepEqual(
      runA.history.map((h) => h.bestReward),
      runB.history.map((h) => h.bestReward),
    );

    const wasmJsPath = path.resolve(import.meta.dirname, "../../../apps/docs/docs/public/wasm/mujoco/mujoco.js");
    const mod = (await import(pathToFileURL(wasmJsPath).href)) as {
      default: () => Promise<MujocoWasmModule>;
    };
    registerMujocoWasmLoader(() => mod.default());
    const sessions = await Promise.all([
      MujocoWasmSession.create({ mjcfXml: ARM6DOF_MJCF_XML, backend: "wasm", dt: 0.01 }),
      MujocoWasmSession.create({ mjcfXml: ARM6DOF_PICK_PLACE_MJCF_XML, backend: "wasm", dt: 0.01 }),
      MujocoWasmSession.create({ mjcfXml: ARM6DOF_MJCF_XML, backend: "wasm", dt: 0.01 }),
      MujocoWasmSession.create({ mjcfXml: ARM6DOF_PICK_PLACE_MJCF_XML, backend: "wasm", dt: 0.01 }),
    ]);
    try {
      for (const s of sessions) {
        assert.equal(s.backendUsed, "wasm");
        const stepOut = s.step([0.1, 0.1, 0, 0, 0, 0], 1);
        assert.equal(stepOut.qpos.length, s.nq);
      }
    } finally {
      for (const s of sessions) s.dispose();
    }
  });
});
