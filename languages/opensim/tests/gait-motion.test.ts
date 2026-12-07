// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseMot, parseOpenSim, serializeMot } from "../src/parser/index.js";
import {
  estimateGaitMetabolicPower,
  evaluateOpenSimPoseForViewer,
  generateNormativeGaitMot,
  solveOpenSimInverseDynamicsTrajectory,
} from "../src/solvers/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

describe("Full-Body Normative Gait Generator, Metabolic Power & Viewer Pose Bridge", () => {
  it("generates bilateral phase-shifted gait waveforms with double-peak knee flexion and arm swing", () => {
    const mot = generateNormativeGaitMot({
      speedMps: 1.25,
      cadenceStepsPerMin: 120, // 1.0 Hz stride -> T_stride = 1.0 s
      durationSec: 2.0,
      dtSec: 0.02,
      inDegrees: false,
    });

    assert.equal(mot.time.length, 101);
    assert.ok(mot.columns["pelvis_tx"]![100]! > 2.4);

    // At t = 0 (phiR = 0, phiL = 0.5): right hip is flexed (+), left hip is extended (-)
    assert.ok(mot.columns["hip_flexion_r"]![0]! > 0.35);
    assert.ok(mot.columns["hip_flexion_l"]![0]! < -0.1);

    // Bilateral symmetry after 0.5 stride (index 25 = 0.50 s)
    assert.ok(Math.abs(mot.columns["hip_flexion_r"]![0]! - mot.columns["hip_flexion_l"]![25]!) < 1e-6);

    // Counter-phase arm swing: arm_flex_r is negative when hip_flexion_r is positive
    assert.ok(mot.columns["arm_flex_r"]![0]! < -0.15);
    assert.ok(mot.columns["arm_flex_l"]![0]! > 0.15);

    // Double-peak knee flexion on right leg during first stride (t in [0, 1.0], indices 0..50)
    const kneeR = mot.columns["knee_angle_r"]!.slice(0, 51);
    const stanceLoadingPeak = Math.min(...kneeR.slice(4, 12)); // ~0.08..0.22s
    const midStanceExt = Math.max(...kneeR.slice(17, 25)); // ~0.34..0.48s
    const swingPeak = Math.min(...kneeR.slice(32, 42)); // ~0.64..0.82s
    assert.ok(stanceLoadingPeak < -0.18, `Expected stance knee loading flexion, got ${stanceLoadingPeak}`);
    assert.ok(midStanceExt > stanceLoadingPeak + 0.1, "Expected mid-stance knee extension between peaks");
    assert.ok(swingPeak < stanceLoadingPeak - 0.5, "Expected deeper swing-phase knee flexion");

    // Lossless .mot round-trip
    const reparsed = parseMot(serializeMot(mot));
    assert.equal(reparsed.time.length, mot.time.length);
    assert.equal(reparsed.columnHeaders.length, mot.columnHeaders.length);
  });

  it("evaluates full-body walking FK and inverse dynamics over full_body_walking.osim", () => {
    const osimPath = join(__dirname, "../../../packages/examples/human-anatomy-digital-twin/full_body_walking.osim");
    const doc = parseOpenSim(readFileSync(osimPath, "utf8"), "file:///full_body_walking.osim");

    assert.equal(doc.bodies.length, 12);
    assert.equal(doc.muscles.length, 6);

    const mot = generateNormativeGaitMot({ speedMps: 1.3, durationSec: 0.4, dtSec: 0.05 });
    const qMid: Record<string, number> = {};
    for (const h of mot.columnHeaders) {
      qMid[h] = mot.columns[h]![4]!;
    }

    const pose = evaluateOpenSimPoseForViewer(doc, qMid, { rect_fem_r: 0.65, gastroc_l: 0.4 });
    assert.equal(pose.bodies.length, 12);
    assert.equal(pose.muscles.length, 6);
    const footR = pose.bodies.find((b) => b.bodyName === "foot_r")!;
    const pelvis = pose.bodies.find((b) => b.bodyName === "pelvis")!;
    assert.ok(pelvis.positionOsimM[1] > footR.positionOsimM[1], "Pelvis must sit superior to foot_r");

    const idMot = solveOpenSimInverseDynamicsTrajectory(doc, mot);
    assert.equal(idMot.time.length, mot.time.length);
    assert.ok(idMot.columns["hip_flexion_r_moment"]!.every((v) => Number.isFinite(v)));

    // Monotonic metabolic power scaling with speed
    const rest = estimateGaitMetabolicPower(0.0);
    const slow = estimateGaitMetabolicPower(0.8);
    const brisk = estimateGaitMetabolicPower(1.8);
    assert.ok(rest.metabolicWatts < slow.metabolicWatts);
    assert.ok(slow.metabolicWatts < brisk.metabolicWatts);
    assert.ok(brisk.targetHeartRateBpm > rest.targetHeartRateBpm);
  });
});
