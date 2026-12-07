// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simulatePulsatileCardioRespiratory } from "../src/anatomy-animator";
import {
  buildCoupledWalkingPhysiologyOptions,
  buildGaitAnimationBindings,
  convertOsimPoseToThree,
  rotationMatrix3ToQuaternion,
} from "../src/gait-animator";

describe("gait-animator", () => {
  it("converts OpenSim 3D bone poses and muscle states into Three.js transforms and radial belly bulges", () => {
    const angle = 0.5;
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const rPinZ = [c, -s, 0, s, c, 0, 0, 0, 1];

    const frame = convertOsimPoseToThree(
      [
        { bodyName: "pelvis", positionOsimM: [0.2, 0.95, 0.0], rotationOsim3x3: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
        { bodyName: "femur_r", positionOsimM: [0.2, 0.88, 0.08], rotationOsim3x3: rPinZ },
      ],
      [
        { muscleName: "rect_fem_r", activation: 0.85, lengthRatio: 0.85 },
        { muscleName: "bicep_fem_lh_r", activation: 0.1, lengthRatio: 1.1 },
      ],
    );

    const pelvis = frame.bones["pelvis"]!;
    const femur = frame.bones["femur_r"]!;
    assert.equal(pelvis.fmaId, "FMA:9578");
    assert.equal(femur.fmaId, "FMA:24474");
    // OpenSim +Y superior maps to Three.js +Y superior; OpenSim +X anterior maps to Three.js +Z anterior
    assert.ok(Math.abs(pelvis.positionThreeM[1] - 0.95) < 1e-12);
    assert.ok(Math.abs(pelvis.positionThreeM[2] - 0.2) < 1e-12);

    const qNorm = Math.hypot(...femur.quaternionThree);
    assert.ok(Math.abs(qNorm - 1.0) < 1e-12);
    assert.deepEqual(rotationMatrix3ToQuaternion([1, 0, 0, 0, 1, 0, 0, 0, 1]), [0, 0, 0, 1]);

    // Shortened & activated rect_fem_r bulges > 1.0; stretched & relaxed bicep_fem_lh_r thins
    const rf = frame.muscles["rect_fem_r"]!;
    const bf = frame.muscles["bicep_fem_lh_r"]!;
    assert.equal(rf.fmaId, "FMA:22428");
    assert.ok(rf.radialBulgeScale > 1.05);
    assert.ok(bf.radialBulgeScale < 1.0);
    assert.match(rf.colorHex, /^#[0-9a-f]{6}$/);
  });

  it("couples walking speed to elevated heart rate, respiratory rate, and cardiac output", () => {
    const restOpts = buildCoupledWalkingPhysiologyOptions(0.0, { durationSec: 3.0 });
    const briskOpts = buildCoupledWalkingPhysiologyOptions(1.8, { durationSec: 3.0 });

    assert.ok((briskOpts.heartRateBpm ?? 0) > (restOpts.heartRateBpm ?? 0) + 30);
    assert.ok((briskOpts.respiratoryRateBpm ?? 0) > (restOpts.respiratoryRateBpm ?? 0) + 5);

    const restSim = simulatePulsatileCardioRespiratory(restOpts);
    const briskSim = simulatePulsatileCardioRespiratory(briskOpts);
    const restFlow = restSim[restSim.length - 1]!.cumulativeFlowMl;
    const briskFlow = briskSim[briskSim.length - 1]!.cumulativeFlowMl;
    assert.ok(briskFlow > restFlow * 1.4, "Brisk walking must significantly increase cumulative cardiac output");

    const bindings = buildGaitAnimationBindings(["pelvis", "femur_r", "tibia_r"]);
    assert.equal(bindings.length, 3);
    assert.equal(bindings[0]!.bindings.length, 6);
  });
});
