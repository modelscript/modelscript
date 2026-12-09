// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MachiningProgram } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCncTendingWorkcell, computeForwardKinematics, lintUrdfRobot, parseUrdf } from "../src/index.js";

const SAMPLE_PROGRAM: MachiningProgram = {
  name: "Bracket_6061",
  format: "gcode",
  units: "mm",
  stock: {
    min: [0, 0, -25],
    max: [120, 80, 0],
    material: "6061-T6",
  },
  tools: {
    1: { id: 1, name: "T1", type: "flat", diameter: 10, fluteLength: 25 },
  },
  segments: [
    {
      kind: "cut",
      start: [10, 10, -5],
      end: [100, 70, -5],
      toolId: 1,
      feedRate: 800,
      spindleRpm: 8000,
    },
  ],
};

describe("UMP MachiningProgram to URDF CNC Tending Workcell Bridge", () => {
  it("builds a complete, lint-clean URDF workcell with exact stock box and reachable 2-link arm", () => {
    const res = buildCncTendingWorkcell(SAMPLE_PROGRAM, {
      robotBaseOffsetMm: [-500, 0, 0],
      robotReachMm: 850,
      fixtureHeightMm: 100,
    });

    // Stock center: x = (0+120)/2 = 60, y = (0+80)/2 = 40, z = 100 + 25/2 = 112.5
    assert.deepStrictEqual(res.stockCenterMm, [60, 40, 112.5]);
    const expectedDist = Math.hypot(60 - -500, 40 - 0, 112.5 - 0);
    assert.ok(Math.abs(res.distanceFromBaseMm - expectedDist) < 0.01);
    assert.strictEqual(res.isReachable, true);

    assert.ok(res.urdfXml.includes('<robot name="cnc_tending_workcell">'));
    assert.ok(res.urdfXml.includes('name="machine_table"'));
    assert.ok(res.urdfXml.includes('name="aluminum_stock"'));
    assert.ok(res.urdfXml.includes('name="shoulder_joint"'));
    assert.ok(res.urdfXml.includes('name="elbow_joint"'));

    const robot = parseUrdf(res.urdfXml);
    assert.strictEqual(robot.name, "cnc_tending_workcell");
    assert.ok(robot.links.has("machine_table"));
    assert.ok(robot.links.has("aluminum_stock"));
    assert.ok(robot.links.has("arm_link_1"));
    assert.ok(robot.links.has("arm_link_2"));
    assert.ok(robot.links.has("tending_gripper"));

    const stockGeom = robot.links.get("aluminum_stock")!.visuals[0]!.geometry;
    assert.strictEqual(stockGeom.type, "box");
    assert.ok(Math.abs(stockGeom.size!.x - 0.12) < 1e-6);
    assert.ok(Math.abs(stockGeom.size!.y - 0.08) < 1e-6);
    assert.ok(Math.abs(stockGeom.size!.z - 0.025) < 1e-6);

    const diags = lintUrdfRobot(robot);
    assert.deepStrictEqual(diags, []);

    const poses = computeForwardKinematics(robot);
    const stockPose = poses.get("aluminum_stock");
    assert.ok(stockPose);
    assert.ok(Math.abs(stockPose.position[0] - 0.06) < 1e-5);
    assert.ok(Math.abs(stockPose.position[1] - 0.04) < 1e-5);
    assert.ok(Math.abs(stockPose.position[2] - 0.1125) < 1e-5);

    const gripperPose = poses.get("tending_gripper");
    assert.ok(gripperPose);
    const eeErrMm = Math.hypot(
      (gripperPose.position[0] - 0.06) * 1000,
      (gripperPose.position[1] - 0.04) * 1000,
      (gripperPose.position[2] - 0.1125) * 1000,
    );
    assert.ok(eeErrMm < 1.0, `Expected gripper to reach stock center within 1mm, got ${eeErrMm}mm`);
  });

  it("flags isReachable=false when stock centroid exceeds robotReachMm and converts inches", () => {
    const farRes = buildCncTendingWorkcell(SAMPLE_PROGRAM, {
      robotBaseOffsetMm: [-1200, 0, 0],
      robotReachMm: 850,
      fixtureHeightMm: 100,
    });
    assert.strictEqual(farRes.isReachable, false);
    assert.ok(farRes.distanceFromBaseMm > 850);

    const inchProgram: MachiningProgram = {
      ...SAMPLE_PROGRAM,
      units: "in",
      stock: { min: [0, 0, -1], max: [4, 2, 0], material: "6061-T6" },
    };
    const inchRes = buildCncTendingWorkcell(inchProgram, { fixtureHeightMm: 100 });
    assert.ok(Math.abs(inchRes.stockCenterMm[0] - 50.8) < 1e-3);
    assert.ok(Math.abs(inchRes.stockCenterMm[1] - 25.4) < 1e-3);
    assert.ok(Math.abs(inchRes.stockCenterMm[2] - 112.7) < 1e-3);
  });
});
