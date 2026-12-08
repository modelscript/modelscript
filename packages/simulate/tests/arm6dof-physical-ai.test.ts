// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
  ARM6DOF_ACTUATOR_MODELICA,
  ARM6DOF_MIN_CLEARANCE_M,
  ARM6DOF_MJCF_XML,
  ARM6DOF_PICK_PLACE_MJCF_XML,
  ARM6DOF_PICK_PLACE_SPACE_ANCHOR,
  ARM6DOF_SAFETY_SYSML,
  computeArm6DofFkAndJacobian,
  encodeBinaryOnnxModelProto,
  evaluateROM,
  importONNXToROM,
  linearizeMujocoTrajectory,
  MujocoWasmSession,
  parseArm6DofOverridesFromFiles,
  registerMujocoWasmLoader,
  runMujocoRollout,
  trainMujocoReluPolicy,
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
      trained.trainedGoalDistM < trained.initialGoalDistM && trained.trainedGoalDistM < 0.08,
      `Expected trained goal distance (${trained.trainedGoalDistM.toFixed(3)}m) < 0.08m`,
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
      verified.isCertifiedSafe,
      true,
      `Expected nominal verification to pass, got clr=${verified.requirements.keepOutClearance.valueM}`,
    );
    assert.equal(
      verified.crownCertifiedSafe,
      true,
      `Expected CROWN tube to pass, got crownWorstClearanceM=${verified.crownWorstClearanceM}`,
    );
    assert.ok(
      verified.crownLinearizationRemainderM > 0,
      `Expected empirical remainder > 0, got ${verified.crownLinearizationRemainderM}`,
    );
    assert.ok(
      verified.crownMaxTubeRadiusM > 0 && verified.crownMaxTubeRadiusM < 0.06,
      `Expected tight CROWN tube radius < 0.06m, got ${verified.crownMaxTubeRadiusM}`,
    );
    assert.ok((verified.overlay.flowpipes?.ee_reachability?.length ?? 0) > 10);
    assert.ok((verified.overlay.clearanceHistory?.length ?? 0) > 10, "Expected 3D clearanceHistory in Stage 3 overlay");
    assert.ok((verified.overlay.barrierShells?.length ?? 0) === 1);
    assert.ok(verified.modelicaTelemetry.daeLoweredEqCount > 0);
    assert.ok(verified.modelicaTelemetry.peakTempC >= 25.0);
    assert.ok(verified.requirements.windingThermal.passed);

    // Verify faulted corner without vs with CBF shield
    const faulted = await verifyArm6DofClosedLoop({
      reluLayers: trained.reluLayers,
      backend: "wasm",
      enableFault: true,
      enableCbfShield: false,
    });
    assert.equal(
      faulted.isCertifiedSafe,
      false,
      `Expected +50% payload fault without shield to violate safety, got clr=${faulted.requirements.keepOutClearance.valueM}`,
    );
    const shielded = await verifyArm6DofClosedLoop({
      reluLayers: trained.reluLayers,
      backend: "wasm",
      enableFault: true,
      enableCbfShield: true,
    });
    assert.equal(shielded.cbfShieldActive, true);
    assert.equal(
      shielded.isCertifiedSafe,
      true,
      `Expected CBF shield to rescue safety under fault, got clr=${shielded.requirements.keepOutClearance.valueM}`,
    );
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
      ppVerified.isCertifiedSafe,
      true,
      `Expected Pick & Place nominal verification to pass, got clr=${ppVerified.requirements.keepOutClearance.valueM}`,
    );
    assert.equal(
      ppVerified.crownCertifiedSafe,
      true,
      `Expected Pick & Place CROWN tube to pass, got crownWorstClearanceM=${ppVerified.crownWorstClearanceM}`,
    );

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
});
